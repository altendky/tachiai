//! Bindings (R4), ported from Android's `ProviderRouteAdmission.kt`: an
//! account, catalog or playback operation pins one candidate and fails
//! closed, for good, once its instance's pool changes.

use super::super::pool::{RouteService, resolve};
use super::core::Context;
use super::*;

fn valid_proof(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

impl Context<'_> {
    pub(super) fn open_binding(
        &mut self,
        binding: i64,
        instance_id: String,
        service: RouteService,
        expected: Option<String>,
    ) {
        if self
            .state
            .bindings
            .iter()
            .any(|entry| entry.binding == binding)
        {
            return;
        }
        let invalid = expected.as_deref().is_some_and(|proof| !valid_proof(proof));
        self.state.bindings.push(RouteBindingState {
            binding,
            instance_id,
            service,
            pinned: expected.filter(|_| !invalid),
            refusal: None,
            passed: false,
        });
        if invalid {
            let index = self.state.bindings.len() - 1;
            self.refuse_binding(index, RouteRefusal::InvalidProof);
        }
    }

    fn refuse_binding(&mut self, index: usize, reason: RouteRefusal) {
        let entry = &mut self.state.bindings[index];
        entry.passed = false;
        if entry.refusal.is_none() {
            entry.refusal = Some(reason);
            let binding = entry.binding;
            self.emit(RouteEffect::RefuseBinding { binding, reason });
        }
    }

    pub(super) fn check_binding(&mut self, binding: i64, read: &OwnerRead, remain_active: bool) {
        let Some(index) = self
            .state
            .bindings
            .iter()
            .position(|entry| entry.binding == binding)
        else {
            return;
        };
        self.state.bindings[index].passed = false;
        let entry = &self.state.bindings[index];
        if entry.refusal.is_some() || !remain_active {
            return;
        }
        match read {
            // Cancellation is not evidence of a changed or unreadable owner.
            OwnerRead::Cancelled => {}
            OwnerRead::Failed => self.refuse_binding(index, RouteRefusal::ReadFailed),
            OwnerRead::Snapshot { .. } | OwnerRead::Unchanged => {
                let pool = self
                    .settings()
                    .and_then(|settings| settings.pool(&entry.instance_id, entry.service));
                let Some(candidate) = pool.and_then(|pool| {
                    resolve(&pool, entry.pinned.as_deref())
                        .ok()
                        .map(|index| pool.candidates[index].clone())
                }) else {
                    self.refuse_binding(index, RouteRefusal::PoolChanged);
                    return;
                };
                // D5: a PerService binding follows the service's one route.
                let moved = self.routing(entry.service).granularity == Granularity::PerService
                    && self
                        .state
                        .selections
                        .iter()
                        .find(|selection| selection.service == entry.service)
                        .is_some_and(|selection| {
                            selection.candidate.configuration != candidate.configuration
                        });
                let entry = &mut self.state.bindings[index];
                if entry.pinned.get_or_insert_with(|| candidate.proof.clone()) != &candidate.proof
                    || moved
                {
                    self.refuse_binding(index, RouteRefusal::OwnerChanged);
                    return;
                }
                entry.passed = true;
            }
        }
    }
}
