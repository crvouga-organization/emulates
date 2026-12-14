use std::{collections::HashMap, net::IpAddr, time::Instant};

// All listeners share the same budgets. Use elapsed time, never wall time.
// No refill tasks, payload buffering, or per-connection timers.
struct Bucket {
    updated: Instant,
    available: f64,
}

impl Bucket {
    fn spend(&mut self, now: Instant, burst: u64, per_second: u64, cost: usize) -> bool {
        let refill = now.duration_since(self.updated).as_secs_f64() * per_second as f64;
        self.available = (self.available + refill).min(burst as f64);
        self.updated = now;
        if self.available < cost as f64 {
            return false;
        }
        self.available -= cost as f64;
        true
    }
}

pub struct Limits {
    sources: HashMap<IpAddr, Bucket>,
    prune: Instant,
    attempts: Bucket,
    outbound: Bucket,
}

impl Limits {
    pub fn new(now: Instant) -> Self {
        Self {
            sources: HashMap::new(),
            prune: now,
            attempts: Bucket {
                updated: now,
                available: 12000.0,
            },
            outbound: Bucket {
                updated: now,
                available: 2147483648.0,
            },
        }
    }

    pub fn accept(&mut self, now: Instant, ip: IpAddr) -> bool {
        if now.duration_since(self.prune).as_secs() >= 30 {
            self.sources
                .retain(|_, b| now.duration_since(b.updated).as_secs() < 60);
            self.prune = now;
        }
        if self.sources.len() >= 16384 && !self.sources.contains_key(&ip) {
            return false;
        }
        let source = self.sources.entry(ip).or_insert(Bucket {
            updated: now,
            available: 48.0,
        });
        source.spend(now, 48, 1, 1)
            && self.attempts.spend(now, 12000, 1, 1)
            && self.charge(now, 16384)
    }

    // Budget both outbound directions, with a per-frame allowance for
    // framing and encryption. This is a proxy, not a provider byte counter.
    pub fn charge(&mut self, now: Instant, length: usize) -> bool {
        self.outbound
            .spend(now, 1 << 31, 160 * 1024, length.saturating_add(96))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn reconnect_bursts_are_bounded_and_recover() {
        let now = Instant::now();
        let mut limits = Limits::new(now);
        let ip = IpAddr::from([127, 0, 0, 1]);
        for _ in 0..48 {
            assert!(limits.accept(now, ip));
        }
        assert!(!limits.accept(now, ip));
        assert!(limits.accept(now, IpAddr::from([127, 0, 0, 2])));
        assert!(limits.accept(now + Duration::from_secs(1), ip));
        assert!(!limits.charge(now + Duration::from_secs(1), 1 << 31));
    }

    #[test]
    fn global_budget_is_shared_across_sources() {
        let now = Instant::now();
        let mut limits = Limits::new(now);
        for i in 0..12000u32 {
            assert!(limits.accept(now, IpAddr::from(i.to_be_bytes())));
        }
        assert!(!limits.accept(now, IpAddr::from([10, 0, 0, 1])));
        assert!(limits.accept(now + Duration::from_secs(60), IpAddr::from([10, 0, 0, 1])));
        assert_eq!(limits.sources.len(), 1);
    }
}
