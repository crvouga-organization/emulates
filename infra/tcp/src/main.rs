use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::{
    collections::HashMap,
    env,
    error::Error,
    future::poll_fn,
    io,
    net::IpAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt, ReadBuf},
    net::{TcpListener, TcpStream},
    sync::Semaphore,
    time::{sleep, timeout},
};
mod limits;
mod tls;
use rustls::{
    client::UnbufferedClientConnection,
    pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
    server::UnbufferedServerConnection,
    ClientConfig, RootCertStore, ServerConfig,
};
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Message},
};

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;
const MAX_CONNECTIONS: usize = 10000;
const MAX_PER_IP: usize = 16;
const IDLE: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
struct Routes {
    listeners: Vec<Listener>,
}
#[derive(Deserialize, Clone, PartialEq)]
struct Listener {
    service: String,
    port: u16,
}

// No per-client destination or upstream URL. Even in local mode we only dial loopback.
struct Relay {
    acceptor: Arc<ServerConfig>,
    connector: Arc<ClientConfig>,
    host: &'static str,
    port: u16,
    slots: Arc<Semaphore>,
    handshakes: Semaphore,
    negotiating: Semaphore,
    clients: Mutex<HashMap<IpAddr, usize>>,
    limits: Mutex<limits::Limits>,
}

type Upstream = tokio_tungstenite::WebSocketStream<tls::Stream>;
type Client = tls::Stream;

fn tune(socket: &TcpStream) -> io::Result<()> {
    socket.set_nodelay(true)?;
    let sock = socket2::SockRef::from(socket);
    sock.set_recv_buffer_size(16384)?;
    sock.set_send_buffer_size(16384)
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Command {
    Read(usize),
    Tls,
    Route(String),
}

fn parse_gssenc_request(packet: &[u8; 8]) -> bool {
    u64::from_be_bytes(*packet) == 0x0000_0008_04d2_1630
}

fn parse_ssl_request(ssl: &[u8; 8]) -> bool {
    u64::from_be_bytes(*ssl) == 0x0000_0008_04d2_162f
}

fn parse_startup_len(prefix: &[u8; 4]) -> Option<usize> {
    let len = u32::from_be_bytes(*prefix) as usize;
    (9..=8192).contains(&len).then_some(len)
}

fn validate_startup_body(body: &[u8]) -> bool {
    body.len() >= 5 && u16::from_be_bytes([body[0], body[1]]) == 3 && body.last() == Some(&0)
}

fn parse_password_body(body: &[u8]) -> Option<&str> {
    if !(33..=129).contains(&body.len()) || body.last() != Some(&0) {
        return None;
    }
    let route = &body[..body.len() - 1];
    route
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
        .then(|| std::str::from_utf8(route).unwrap())
}

fn encode_pg_error(code: &str, message: &str) -> Vec<u8> {
    let mut fields = Vec::with_capacity(24 + code.len() + message.len());
    for (tag, val) in [
        (b'S', "FATAL"),
        (b'V', "FATAL"),
        (b'C', code),
        (b'M', message),
    ] {
        fields.push(tag);
        fields.extend_from_slice(val.as_bytes());
        fields.push(0);
    }
    fields.push(0);
    let mut frame = Vec::with_capacity(5 + fields.len());
    frame.push(b'E');
    frame.extend_from_slice(&((fields.len() + 4) as u32).to_be_bytes());
    frame.extend_from_slice(&fields);
    frame
}

async fn send_pg_error<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    code: &str,
    message: &str,
) {
    let frame = encode_pg_error(code, message);
    let _ = writer.write_all(&frame).await;
    let _ = writer.flush().await;
}

fn upstream_error_code_and_message(
    err: &tokio_tungstenite::tungstenite::Error,
) -> (&'static str, &'static str) {
    if let tokio_tungstenite::tungstenite::Error::Http(resp) = err {
        match resp.status().as_u16() {
            401 | 403 => return ("28P01", "password authentication failed"),
            404 => return ("28P01", "fleet not found or expired"),
            429 => return ("53300", "too many connections or hosted limit reached"),
            _ => {}
        }
    }
    ("53300", "hosted database temporarily unavailable")
}

impl Relay {
    // The Worker trusts x-emulates-client only from this relay's own address,
    // so per-client fair shares follow the real client, not the shared relay.
    async fn dial(&self, path: &str, ticket: Option<(&str, IpAddr)>) -> Result<Upstream> {
        let mut request =
            format!("wss://{}:{}/v1/{path}", self.host, self.port).into_client_request()?;
        request
            .headers_mut()
            .insert("x-emulates-relay-version", "1".parse()?);
        if let Some((value, client)) = ticket {
            let headers = request.headers_mut();
            headers.insert("x-emulates-fleet", value.parse()?);
            headers.insert("x-emulates-client", client.to_string().parse()?);
        }
        let socket = TcpStream::connect((self.host, self.port)).await?;
        tune(&socket)?;
        let engine =
            UnbufferedClientConnection::new(self.connector.clone(), self.host.try_into()?)?;
        let tls = tls::Stream::open(socket, tls::Engine::Client(engine)).await?;
        let config = WebSocketConfig::default()
            .read_buffer_size(512)
            .write_buffer_size(0)
            .max_message_size(Some(8192))
            .max_frame_size(Some(8192));
        Ok(client_async_with_config(request, tls, Some(config))
            .await?
            .0)
    }

    async fn serve(self: Arc<Self>, listener: TcpListener, service: String) {
        let service = Arc::new(service);
        loop {
            let Ok((tcp, addr)) = listener.accept().await else {
                sleep(Duration::from_millis(100)).await;
                continue;
            };
            let ip = addr.ip();
            let Ok(slot) = self.slots.clone().try_acquire_owned() else {
                continue;
            };
            {
                let mut clients = self.clients.lock().unwrap();
                let count = clients.entry(ip).or_default();
                if *count >= MAX_PER_IP || !self.limits.lock().unwrap().accept(Instant::now(), ip) {
                    if *count == 0 {
                        clients.remove(&ip);
                    }
                    continue;
                }
                *count += 1;
            }
            let relay = self.clone();
            let service = service.clone();
            tokio::spawn(async move {
                let _slot = slot;
                // Never log credentials, payloads, or upstream error responses.
                let _ = timeout(Duration::from_secs(900), relay.session(tcp, &service)).await;
                let mut clients = relay.clients.lock().unwrap();
                if let Some(n) = clients.get_mut(&ip) {
                    *n -= 1;
                    if *n == 0 {
                        clients.remove(&ip);
                    }
                }
            });
        }
    }

    async fn negotiate_postgres(&self, mut tcp: TcpStream) -> Result<(Client, Upstream)> {
        let _queued = self.negotiating.try_acquire()?;
        let _handshake = self.handshakes.acquire().await?;
        tune(&tcp)?;
        let client = tcp.peer_addr()?.ip();
        let mut ssl = [0u8; 8];
        tcp.read_exact(&mut ssl).await?;
        if parse_gssenc_request(&ssl) {
            tcp.write_all(b"N").await?;
            tcp.flush().await?;
            tcp.read_exact(&mut ssl).await?;
        }
        if !parse_ssl_request(&ssl) {
            send_pg_error(
                &mut tcp,
                "28000",
                "TLS is required (use sslmode=verify-full)",
            )
            .await;
            return Err("TLS required".into());
        }
        tcp.write_all(b"S").await?;
        tcp.flush().await?;
        let engine = UnbufferedServerConnection::new(self.acceptor.clone())?;
        let mut secure = tls::Stream::open(tcp, tls::Engine::Server(engine)).await?;
        let mut prefix = [0u8; 4];
        secure.read_exact(&mut prefix).await?;
        let Some(length) = parse_startup_len(&prefix) else {
            send_pg_error(&mut secure, "08P01", "invalid startup packet length").await;
            return Err("Startup size".into());
        };
        let mut body = vec![0u8; length - 4];
        secure.read_exact(&mut body).await?;
        if !validate_startup_body(&body) {
            send_pg_error(&mut secure, "08P01", "unsupported protocol version").await;
            return Err("Startup".into());
        }
        secure.write_all(&[82, 0, 0, 0, 8, 0, 0, 0, 3]).await?;
        secure.flush().await?;
        let mut auth_head = [0u8; 5];
        secure.read_exact(&mut auth_head).await?;
        let auth_len =
            u32::from_be_bytes([auth_head[1], auth_head[2], auth_head[3], auth_head[4]]) as usize;
        if auth_head[0] != b'p' || !(5..=1024).contains(&auth_len) {
            send_pg_error(&mut secure, "28P01", "password authentication failed").await;
            return Err("Authentication".into());
        }
        let mut auth_body = vec![0u8; auth_len - 4];
        secure.read_exact(&mut auth_body).await?;
        let Some(route) = parse_password_body(&auth_body).map(str::to_owned) else {
            send_pg_error(&mut secure, "28P01", "password authentication failed").await;
            return Err("Authentication".into());
        };
        let mut startup = Vec::with_capacity(length);
        startup.extend_from_slice(&prefix);
        startup.extend_from_slice(&body);
        let mut upstream = match self.dial("postgres", Some((&route, client))).await {
            Ok(ws) => ws,
            Err(err) => {
                let (code, message) = err
                    .downcast_ref::<tokio_tungstenite::tungstenite::Error>()
                    .map(upstream_error_code_and_message)
                    .unwrap_or(("53300", "hosted database temporarily unavailable"));
                send_pg_error(&mut secure, code, message).await;
                return Err(err);
            }
        };
        upstream.send(Message::binary(startup)).await?;
        Ok((secure, upstream))
    }

    // Only authenticated Worker frames are controls. Client bytes are always binary data.
    async fn negotiate(&self, tcp: TcpStream, service: &str) -> Result<(Client, Upstream)> {
        if service == "postgres" {
            return self.negotiate_postgres(tcp).await;
        }
        // Bound the wait queue independently from established sessions.
        let _queued = self.negotiating.try_acquire()?;
        let _handshake = self.handshakes.acquire().await?;
        tune(&tcp)?;
        let client = tcp.peer_addr()?.ip();
        let mut control = self.dial(&format!("tcp/{service}"), None).await?;
        let mut secure: Option<Client> = None;
        let mut raw = Some(tcp);
        let mut remaining = 16_384usize;
        for _ in 0..24 {
            let message = control.next().await.ok_or("missing control")??;
            let stream: &mut dyn Duplex = match &mut secure {
                Some(tls) => tls,
                None => raw.as_mut().ok_or("missing socket")?,
            };
            match message {
                Message::Binary(bytes) => {
                    remaining = remaining
                        .checked_sub(bytes.len())
                        .ok_or("handshake limit")?;
                    stream.write_all(&bytes).await?;
                    stream.flush().await?;
                }
                Message::Text(text) => match serde_json::from_str::<Command>(&text)? {
                    Command::Read(n) if (1..=8192).contains(&n) => {
                        remaining = remaining.checked_sub(n).ok_or("handshake limit")?;
                        let mut bytes = vec![0; n];
                        stream.read_exact(&mut bytes).await?;
                        control.send(Message::binary(bytes)).await?;
                    }
                    Command::Tls if secure.is_none() => {
                        let engine = UnbufferedServerConnection::new(self.acceptor.clone())?;
                        secure = Some(
                            tls::Stream::open(
                                raw.take().ok_or("already secure")?,
                                tls::Engine::Server(engine),
                            )
                            .await?,
                        );
                    }
                    Command::Route(ticket) if secure.is_some() && ticket.len() <= 256 => {
                        let Some(Ok(Message::Binary(startup))) = control.next().await else {
                            return Err("missing startup".into());
                        };
                        drop(control);
                        let mut upstream = self.dial(service, Some((&ticket, client))).await?;
                        if !startup.is_empty() {
                            upstream.send(Message::binary(startup)).await?;
                        }
                        return Ok((secure.ok_or("TLS required")?, upstream));
                    }
                    _ => return Err("invalid command".into()),
                },
                _ => return Err("unexpected handshake".into()),
            }
        }
        Err("too many handshake steps".into())
    }

    async fn session(&self, tcp: TcpStream, service: &str) -> Result<()> {
        let (mut client, mut upstream) = timeout(
            Duration::from_secs(12),
            Box::pin(self.negotiate(tcp, service)),
        )
        .await??;
        loop {
            tokio::select! {
                chunk = poll_fn(|cx| {
                    // Scratch space lives only during the poll. Idle tasks retain no read buffer.
                    let mut scratch = [0; 8192];
                    let mut read = ReadBuf::new(&mut scratch);
                    std::pin::Pin::new(&mut client).poll_read(cx, &mut read).map_ok(|()| read.filled().to_vec())
                }) => {
                    let bytes = chunk?;
                    if bytes.is_empty() { break }
                    if !self.limits.lock().unwrap().charge(Instant::now(), bytes.len()) { break }
                    timeout(IDLE, upstream.send(Message::binary(bytes))).await??;
                }
                message = upstream.next() => match message.transpose()? {
                    Some(Message::Binary(data)) => timeout(IDLE, async {
                        if !self.limits.lock().unwrap().charge(Instant::now(), data.len()) {
                            return Err(io::Error::other("transfer budget exhausted"));
                        }
                        client.write_all(&data).await?;
                        client.flush().await
                    }).await??,
                    Some(Message::Ping(_)) => timeout(IDLE, upstream.flush()).await??,
                    Some(Message::Pong(_)) => (),
                    _ => break,
                },
                _ = sleep(IDLE) => break,
            }
        }
        Ok(())
    }

    async fn routes(&self) -> Result<Vec<Listener>> {
        let mut ws = self.dial("tcp/listeners", None).await?;
        let data = ws.next().await.ok_or("missing routes")??;
        let routes: Routes = serde_json::from_str(data.to_text()?)?;
        validate(&routes.listeners)?;
        Ok(routes.listeners)
    }
}

trait Duplex: AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + tokio::io::AsyncWrite + Unpin + Send> Duplex for T {}

fn validate(routes: &[Listener]) -> Result<()> {
    if routes.is_empty() || routes.len() > 32 {
        return Err("listener count".into());
    }
    for (i, r) in routes.iter().enumerate() {
        if r.port < 1024
            || r.service == "listeners"
            || r.service.is_empty()
            || r.service.len() > 48
            || !r.service.as_bytes()[0].is_ascii_lowercase()
            || !r
                .service
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            || routes[..i]
                .iter()
                .any(|other| other.port == r.port || other.service == r.service)
        {
            return Err("invalid listener".into());
        }
    }
    Ok(())
}

fn main() -> Result<()> {
    // Bound blocking DNS lookups below the systemd task limit.
    tokio::runtime::Builder::new_current_thread()
        .max_blocking_threads(4)
        .enable_all()
        .build()?
        .block_on(run())
}

async fn run() -> Result<()> {
    let dir = PathBuf::from(env::var("CREDENTIALS_DIRECTORY")?);
    let certs = |file: &str| {
        CertificateDer::pem_file_iter(dir.join(file))?.collect::<std::result::Result<Vec<_>, _>>()
    };
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let server = ServerConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(
            certs("fullchain.pem")?,
            PrivateKeyDer::from_pem_file(dir.join("privkey.pem"))?,
        )?;
    let mut roots = RootCertStore::empty();
    let local = env::var("LOCAL_UPSTREAM_PORT")
        .ok()
        .map(|s| s.parse::<u16>())
        .transpose()?;
    let host = if local.is_some() {
        for cert in certs("ca.pem")? {
            roots.add(cert)?;
        }
        "127.0.0.1"
    } else {
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        "fleet.emulates.dev"
    };
    let client = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let relay = Arc::new(Relay {
        acceptor: Arc::new(server),
        connector: Arc::new(client),
        host,
        port: local.unwrap_or(443),
        slots: Arc::new(Semaphore::new(MAX_CONNECTIONS)),
        handshakes: Semaphore::new(64),
        negotiating: Semaphore::new(576),
        clients: Mutex::new(HashMap::new()),
        limits: Mutex::new(limits::Limits::new(Instant::now())),
    });
    // Replace the listener set only after every new bind succeeds. Established
    // sessions run in their own tasks and survive removal of their listener.
    let mut running = HashMap::<u16, (String, tokio::task::JoinHandle<()>)>::new();
    loop {
        if let Ok(Ok(routes)) = timeout(Duration::from_secs(8), relay.routes()).await {
            let mut pending = Vec::new();
            let mut valid = true;
            for route in &routes {
                if let Some((service, _)) = running.get(&route.port) {
                    if service != &route.service {
                        valid = false;
                        break;
                    }
                    continue;
                }
                let addr = if local.is_some() {
                    ("127.0.0.1", 0)
                } else {
                    ("0.0.0.0", route.port)
                };
                let Ok(listener) = TcpListener::bind(addr).await else {
                    valid = false;
                    break;
                };
                pending.push((route, listener));
            }
            if valid {
                running.retain(|port, (_, task)| {
                    if routes.iter().any(|r| r.port == *port) {
                        return true;
                    }
                    task.abort();
                    false
                });
                for (route, listener) in pending {
                    println!("{} {}", route.service, listener.local_addr()?.port());
                    let task = tokio::spawn(relay.clone().serve(listener, route.service.clone()));
                    running.insert(route.port, (route.service.clone(), task));
                }
            }
        }
        sleep(Duration::from_secs(if local.is_some() {
            1
        } else if running.is_empty() {
            5
        } else {
            300
        }))
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn route(name: &str, port: u16) -> Listener {
        Listener {
            service: name.into(),
            port,
        }
    }

    #[test]
    fn reject_conflicts_invalid_ports_and_paths() {
        let a = route("one", 1111);
        assert!(validate(&[a.clone(), route("two", 2222)]).is_ok());
        assert!(validate(&[]).is_err());
        for b in [
            route("two", 1111),
            route("one", 2222),
            route("bad/path", 2222),
            route("listeners", 3333),
            route("low", 443),
        ] {
            assert!(validate(&[a.clone(), b]).is_err())
        }
    }

    #[test]
    fn ignore_unknown_route_fields() {
        let parsed: Routes = serde_json::from_str(
            r#"{"future":"v2","listeners":[{"service":"echo","port":1234,"url":"wss://example.org"}]}"#,
        )
        .unwrap();
        assert_eq!(parsed.listeners.len(), 1);
        assert_eq!(parsed.listeners[0].service, "echo");
        assert_eq!(parsed.listeners[0].port, 1234);
    }

    #[test]
    fn postgres_handshake_parsers_match_protocol_bounds() {
        assert!(parse_gssenc_request(
            &0x0000_0008_04d2_1630u64.to_be_bytes()
        ));
        assert!(!parse_gssenc_request(
            &0x0000_0008_04d2_162fu64.to_be_bytes()
        ));
        assert!(parse_ssl_request(&0x0000_0008_04d2_162fu64.to_be_bytes()));
        assert!(!parse_ssl_request(&[0; 8]));

        assert_eq!(parse_startup_len(&9u32.to_be_bytes()), Some(9));
        assert_eq!(parse_startup_len(&8192u32.to_be_bytes()), Some(8192));
        assert_eq!(parse_startup_len(&8u32.to_be_bytes()), None);
        assert_eq!(parse_startup_len(&8193u32.to_be_bytes()), None);

        let mut valid_body = Vec::from(196_608u32.to_be_bytes());
        valid_body.extend_from_slice(b"user\0postgres\0\0");
        assert!(validate_startup_body(&valid_body));
        let mut proto_32 = valid_body.clone();
        proto_32[3] = 2;
        assert!(validate_startup_body(&proto_32));
        assert!(!validate_startup_body(&196_608u32.to_be_bytes()));
        let mut bad_major = valid_body.clone();
        bad_major[1] = 2;
        assert!(!validate_startup_body(&bad_major));
        let mut no_nul = valid_body.clone();
        *no_nul.last_mut().unwrap() = b'x';
        assert!(!validate_startup_body(&no_nul));

        let mut auth_body = [0u8; 65];
        auth_body[..64].fill(b'a');
        auth_body[64] = 0;
        assert_eq!(
            parse_password_body(&auth_body),
            Some("a".repeat(64).as_str())
        );
        let mut v2_body = [0u8; 97];
        v2_body[..96].fill(b'Z');
        v2_body[10] = b'_';
        v2_body[11] = b'-';
        v2_body[96] = 0;
        assert_eq!(
            parse_password_body(&v2_body),
            Some(std::str::from_utf8(&v2_body[..96]).unwrap())
        );
        assert_eq!(parse_password_body(&[b'a'; 10]), None);
        assert_eq!(parse_password_body(&[b'a'; 130]), None);
        let mut bad_char = auth_body;
        bad_char[10] = b'/';
        assert_eq!(parse_password_body(&bad_char), None);
        let mut bad_nul = auth_body;
        bad_nul[64] = b'a';
        assert_eq!(parse_password_body(&bad_nul), None);

        let err = encode_pg_error("28P01", "password authentication failed");
        assert_eq!(err[0], b'E');
        let len = u32::from_be_bytes([err[1], err[2], err[3], err[4]]) as usize;
        assert_eq!(len + 1, err.len());
        assert_eq!(*err.last().unwrap(), 0);
        assert!(err.windows(5).any(|w| w == b"28P01"));
    }

    #[test]
    fn upstream_http_status_maps_to_postgres_sqlstate() {
        let map_status = |code: u16| {
            let resp = tokio_tungstenite::tungstenite::http::Response::builder()
                .status(code)
                .body(None)
                .unwrap();
            let err = tokio_tungstenite::tungstenite::Error::Http(Box::new(resp));
            upstream_error_code_and_message(&err).0
        };
        assert_eq!(map_status(401), "28P01");
        assert_eq!(map_status(403), "28P01");
        assert_eq!(map_status(404), "28P01");
        assert_eq!(map_status(429), "53300");
        assert_eq!(map_status(503), "53300");
    }
}
