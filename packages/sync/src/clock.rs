//! Version vectors: per-device change counters attached to every field.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// How two version vectors relate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Causality {
    /// Both describe exactly the same changes.
    Equal,
    /// The left side has seen only a subset of the right side's changes.
    Before,
    /// The left side has seen every change the right side has, and more.
    After,
    /// Each side has changes the other hasn't seen.
    Concurrent,
}

/// Change counters keyed by device ID. A missing device counts as zero.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct VersionVector(BTreeMap<String, u64>);

impl VersionVector {
    /// An empty vector: no changes seen.
    pub fn new() -> Self {
        Self::default()
    }

    /// A vector with one change by `device`.
    pub fn single(device: &str) -> Self {
        Self::new().bumped(device)
    }

    /// The counter for `device`, zero when absent.
    pub fn get(&self, device: &str) -> u64 {
        self.0.get(device).copied().unwrap_or(0)
    }

    /// Devices with a nonzero counter, in ID order.
    pub fn devices(&self) -> impl Iterator<Item = &str> {
        self.0.keys().map(String::as_str)
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(crate) fn counters(&self) -> impl Iterator<Item = (&str, u64)> {
        self.0
            .iter()
            .map(|(device, counter)| (device.as_str(), *counter))
    }

    /// Compares the changes each side has seen.
    pub fn compare(&self, other: &Self) -> Causality {
        let (mut less, mut greater) = (false, false);
        for device in self.0.keys().chain(other.0.keys()) {
            let (left, right) = (self.get(device), other.get(device));
            less |= left < right;
            greater |= left > right;
        }
        match (less, greater) {
            (false, false) => Causality::Equal,
            (true, false) => Causality::Before,
            (false, true) => Causality::After,
            (true, true) => Causality::Concurrent,
        }
    }

    /// True when this vector has seen every change `other` has.
    pub fn covers(&self, other: &Self) -> bool {
        matches!(self.compare(other), Causality::Equal | Causality::After)
    }

    /// The pointwise maximum: every change either side has seen.
    pub fn merged(&self, other: &Self) -> Self {
        let mut result = self.0.clone();
        for (device, counter) in &other.0 {
            let entry = result.entry(device.clone()).or_insert(0);
            *entry = (*entry).max(*counter);
        }
        Self(result)
    }

    /// This vector plus one new change by `device`.
    pub fn bumped(&self, device: &str) -> Self {
        let mut result = self.0.clone();
        let entry = result.entry(device.to_owned()).or_insert(0);
        *entry = entry.saturating_add(1);
        Self(result)
    }
}

impl<const N: usize> From<[(&str, u64); N]> for VersionVector {
    fn from(entries: [(&str, u64); N]) -> Self {
        Self(
            entries
                .into_iter()
                .filter(|(_, counter)| *counter > 0)
                .map(|(device, counter)| (device.to_owned(), counter))
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comparison_covers_every_relation() {
        let a = VersionVector::from([("a", 2), ("b", 1)]);
        assert_eq!(a.compare(&a.clone()), Causality::Equal);
        assert_eq!(
            a.compare(&VersionVector::from([("a", 2), ("b", 2)])),
            Causality::Before
        );
        assert_eq!(
            a.compare(&VersionVector::from([("a", 1)])),
            Causality::After
        );
        assert_eq!(
            a.compare(&VersionVector::from([("a", 1), ("b", 2)])),
            Causality::Concurrent
        );
        assert_eq!(
            VersionVector::new().compare(&VersionVector::new()),
            Causality::Equal
        );
    }

    #[test]
    fn merge_and_bump() {
        let a = VersionVector::from([("a", 2), ("b", 1)]);
        let b = VersionVector::from([("b", 3), ("c", 1)]);
        assert_eq!(
            a.merged(&b),
            VersionVector::from([("a", 2), ("b", 3), ("c", 1)])
        );
        assert_eq!(
            a.bumped("c"),
            VersionVector::from([("a", 2), ("b", 1), ("c", 1)])
        );
        assert!(a.merged(&b).covers(&a) && a.merged(&b).covers(&b));
    }
}
