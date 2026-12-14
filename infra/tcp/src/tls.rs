//! Tokio adapter for rustls' unbuffered API. Idle streams keep no record
//! buffers. The TLS library owns all handshake, verification and record logic.
use rustls::{
    client::UnbufferedClientConnection,
    server::UnbufferedServerConnection,
    unbuffered::{ConnectionState, EncodeError, UnbufferedStatus},
};
use std::{
    future::poll_fn,
    io::{self, ErrorKind},
    pin::Pin,
    task::{ready, Context, Poll},
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
};

pub enum Engine {
    Client(UnbufferedClientConnection),
    Server(UnbufferedServerConnection),
}

pub struct Stream {
    socket: TcpStream,
    engine: Engine,
    incoming: Vec<u8>,
    outgoing: Vec<u8>,
    sent: usize,
    plain: Vec<u8>,
    consumed: usize,
}

enum Step {
    Continue,
    Read,
    Plain(Vec<u8>),
    Written(usize),
    Closed,
}

fn step<D>(
    status: UnbufferedStatus<'_, '_, D>,
    out: &mut Vec<u8>,
    write: Option<&[u8]>,
) -> io::Result<(usize, Step)> {
    let mut discard = status.discard;
    let next = match status.state.map_err(io::Error::other)? {
        ConnectionState::EncodeTlsData(mut encoder) => {
            out.resize(2048, 0);
            let n = match encoder.encode(out) {
                Err(EncodeError::InsufficientSize(size)) if size.required_size <= 65536 => {
                    out.resize(size.required_size, 0);
                    encoder.encode(out).map_err(io::Error::other)?
                }
                result => result.map_err(io::Error::other)?,
            };
            out.truncate(n);
            Step::Continue
        }
        ConnectionState::TransmitTlsData(tx) => {
            tx.done();
            Step::Continue
        }
        ConnectionState::BlockedHandshake => Step::Read,
        ConnectionState::ReadTraffic(mut rx) => {
            let record = rx
                .next_record()
                .ok_or(ErrorKind::InvalidData)?
                .map_err(io::Error::other)?;
            discard += record.discard;
            Step::Plain(record.payload.to_vec())
        }
        ConnectionState::WriteTraffic(mut tx) => match write {
            None => Step::Read,
            Some(data) => {
                let n = data.len().min(8192);
                if n > 0 {
                    out.resize(n + 256, 0);
                    let size = tx.encrypt(&data[..n], out).map_err(io::Error::other)?;
                    out.truncate(size);
                }
                Step::Written(n)
            }
        },
        ConnectionState::PeerClosed | ConnectionState::Closed => Step::Closed,
        _ => return Err(ErrorKind::InvalidData.into()),
    };
    Ok((discard, next))
}

impl Stream {
    pub async fn open(socket: TcpStream, engine: Engine) -> io::Result<Self> {
        let mut tls = Self {
            socket,
            engine,
            incoming: Vec::new(),
            outgoing: Vec::new(),
            sent: 0,
            plain: Vec::new(),
            consumed: 0,
        };
        poll_fn(|cx| tls.drive(cx, Some(&[]))).await?;
        Ok(tls)
    }

    fn flush_records(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        while self.sent < self.outgoing.len() {
            let n = ready!(Pin::new(&mut self.socket).poll_write(cx, &self.outgoing[self.sent..]))?;
            if n == 0 {
                return Poll::Ready(Err(ErrorKind::WriteZero.into()));
            }
            self.sent += n;
        }
        self.sent = 0;
        self.outgoing = Vec::new();
        Poll::Ready(Ok(()))
    }

    // On Pending only the unfinished record and the write cursor survive.
    // Drain ciphertext before acknowledging TransmitTlsData, even on partial writes.
    fn drive(&mut self, cx: &mut Context<'_>, write: Option<&[u8]>) -> Poll<io::Result<usize>> {
        loop {
            ready!(self.flush_records(cx))?;
            let (discard, next) = match &mut self.engine {
                Engine::Server(conn) => step(
                    conn.process_tls_records(&mut self.incoming),
                    &mut self.outgoing,
                    write,
                )?,
                Engine::Client(conn) => step(
                    conn.process_tls_records(&mut self.incoming),
                    &mut self.outgoing,
                    write,
                )?,
            };
            if discard == self.incoming.len() {
                self.incoming = Vec::new()
            } else {
                self.incoming.drain(..discard);
            }
            match next {
                Step::Continue => (),
                Step::Closed => {
                    return Poll::Ready(if write.is_some() {
                        Err(ErrorKind::BrokenPipe.into())
                    } else {
                        Ok(0)
                    })
                }
                Step::Written(n) => return Poll::Ready(Ok(n)),
                Step::Plain(bytes) => {
                    if self.plain.len() + bytes.len() > 65536 {
                        return Poll::Ready(Err(ErrorKind::InvalidData.into()));
                    }
                    self.plain.extend_from_slice(&bytes);
                    if write.is_none() && !self.plain.is_empty() {
                        return Poll::Ready(Ok(self.plain.len()));
                    }
                }
                Step::Read => {
                    let mut scratch = [0; 4096];
                    let mut buf = ReadBuf::new(&mut scratch);
                    ready!(Pin::new(&mut self.socket).poll_read(cx, &mut buf))?;
                    if buf.filled().is_empty() {
                        return Poll::Ready(Err(ErrorKind::UnexpectedEof.into()));
                    }
                    if self.incoming.len() + buf.filled().len() > 65536 {
                        return Poll::Ready(Err(ErrorKind::InvalidData.into()));
                    }
                    self.incoming.extend_from_slice(buf.filled());
                }
            }
        }
    }
}
impl AsyncRead for Stream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        if self.plain.is_empty() {
            ready!(self.drive(cx, None))?;
        }
        let n = buf.remaining().min(self.plain.len() - self.consumed);
        buf.put_slice(&self.plain[self.consumed..self.consumed + n]);
        self.consumed += n;
        if self.consumed == self.plain.len() {
            self.consumed = 0;
            self.plain = Vec::new();
        }
        Poll::Ready(Ok(()))
    }
}
impl AsyncWrite for Stream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.drive(cx, Some(data))
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.flush_records(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        ready!(self.flush_records(cx))?;
        Pin::new(&mut self.socket).poll_shutdown(cx)
    }
}
