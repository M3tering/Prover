//! Conservative admission estimates, not a replacement for eth_estimateGas.
use alloy_primitives::U256;
use anyhow::{ensure, Result};
#[derive(Debug, Clone, Copy)]
pub struct Budget {
    pub execution_limit: u64,
    pub total_limit: u64,
    pub fixed_execution: u64,
    pub per_word_overhead: u64,
    pub post_repricing: bool,
}
impl Budget {
    pub fn defaults(post_repricing: bool) -> Self {
        Self {
            post_repricing,
            execution_limit: 16_777_216,
            total_limit: if post_repricing {
                170_000_000
            } else {
                16_777_216
            },
            // Calibrated against the Sepolia gateway and dense overlapping
            // writes. The legacy schedule retains its original allowances.
            fixed_execution: if post_repricing { 325_000 } else { 1_500_000 },
            per_word_overhead: if post_repricing { 1_500 } else { 1_800 },
        }
    }

    pub fn estimate(&self, old: &[U256]) -> Result<(u64, u64)> {
        let fresh = old.iter().filter(|w| w.is_zero()).count() as u64;
        let count = old.len() as u64;
        let (per_existing, per_fresh, state) = if self.post_repricing {
            (12_200, 12_200, 97_920)
        } else {
            (5_000, 22_100, 0)
        };
        let execution = self
            .fixed_execution
            .checked_add(
                count
                    .checked_mul(self.per_word_overhead)
                    .ok_or_else(|| anyhow::anyhow!("budget overflow"))?,
            )
            .and_then(|x| x.checked_add((count - fresh) * per_existing + fresh * per_fresh))
            .ok_or_else(|| anyhow::anyhow!("budget overflow"))?;
        let total = execution
            // Reserve the possible first write of the dynamic array length.
            .checked_add((fresh + u64::from(fresh > 0)) * state)
            .ok_or_else(|| anyhow::anyhow!("budget overflow"))?;
        Ok((execution, total))
    }
    /// Binary search using the exact admission model including total gas headroom.
    pub fn max_homogeneous(&self, fresh: bool, ceiling: usize) -> usize {
        let words = vec![if fresh { U256::ZERO } else { U256::from(1) }; ceiling];
        let (mut low, mut high) = (0, ceiling);
        while low < high {
            let mid = low + (high - low + 1) / 2;
            if self.fits(&words[..mid]) {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        low
    }
    pub fn fits(&self, old: &[U256]) -> bool {
        self.estimate(old).is_ok_and(|(e, t)| {
            // On the split schedule, regular gas has its own calibrated
            // allowance. Padding tx.gas protects total gas and funding only.
            let fits_execution = if self.post_repricing {
                e <= self.execution_limit
            } else {
                padded(e).is_some_and(|x| x <= self.execution_limit)
            };
            fits_execution && padded(t).is_some_and(|x| x <= self.total_limit)
        })
    }
}
pub fn padded(gas: u64) -> Option<u64> {
    gas.checked_add(gas.div_ceil(5))
}

pub fn require_funding(balance: U256, gas: u64, max_fee: u128, reserve: U256) -> Result<()> {
    let required = U256::from(gas)
        .checked_mul(U256::from(max_fee))
        .and_then(|x| x.checked_add(reserve))
        .ok_or_else(|| anyhow::anyhow!("funding overflow"))?;
    ensure!(
        balance >= required,
        "insufficient pending ETH balance for gas limit × max fee + reserve"
    );
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fresh_and_existing_differ_in_state_dimension() {
        let b = Budget {
            execution_limit: 16_000_000,
            total_limit: 100_000_000,
            fixed_execution: 0,
            per_word_overhead: 0,
            post_repricing: true,
        };
        assert_eq!(
            b.estimate(&[U256::ZERO, U256::from(1)]).unwrap(),
            (24_400, 220_240)
        );
    }
    #[test]
    fn both_budgets_apply() {
        let b = Budget {
            execution_limit: 15_000,
            total_limit: 100_000,
            fixed_execution: 0,
            per_word_overhead: 0,
            post_repricing: true,
        };
        assert!(b.fits(&[U256::from(1)]));
        assert!(!b.fits(&[U256::ZERO]));
        assert!(!b.fits(&[U256::from(1); 2]));
    }
    #[test]
    fn maximum_is_admitted_but_next_word_is_not() {
        for post in [false, true] {
            for fresh in [false, true] {
                let b = Budget::defaults(post);
                let count = b.max_homogeneous(fresh, 4096);
                let old = if fresh { U256::ZERO } else { U256::from(1) };
                assert!(b.fits(&vec![old; count]));
                assert!(!b.fits(&vec![old; count + 1]));
                assert_eq!(
                    count,
                    match (post, fresh) {
                        (false, false) => 1835,
                        (false, true) => 522,
                        (true, _) => 1200,
                    }
                );
            }
        }
    }
    #[test]
    fn dense_batch_obeys_both_dimensions_and_rpc_cap() {
        let mut b = Budget::defaults(true);
        assert_eq!(
            b.estimate(&[U256::ZERO; 1200]).unwrap(),
            (16_765_000, 134_366_920)
        );
        b.total_limit = 49_984_998;
        assert_eq!(b.max_homogeneous(false, 4096), 1200);
        assert_eq!(b.max_homogeneous(true, 4096), 369);
        let mut mixed = vec![U256::from(1); 1200];
        mixed[..253].fill(U256::ZERO);
        assert!(b.fits(&mixed));
        mixed[253] = U256::ZERO;
        assert!(!b.fits(&mixed));
        assert_eq!(padded(u64::MAX), None);
    }
    #[test]
    fn funding_uses_max_fee_not_current_base_fee() {
        assert!(require_funding(U256::from(199), 10, 20, U256::ZERO).is_err());
        assert!(require_funding(U256::from(200), 10, 20, U256::ZERO).is_ok());
        assert!(require_funding(U256::from(200), 10, 20, U256::from(1)).is_err());
    }
}
