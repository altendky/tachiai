//! Startup scopes and their walk (R2), ported from Android's
//! `ProviderRouteStartup.kt`. Lease receipts, cleanup confirmation and the
//! quarantine gate stay native: the host reports them as
//! `ScopeCleanupUnconfirmed`.

use super::super::MAX_PROVIDER_ROUTES;
use super::super::STARTUP_DEADLINE_MS;
use super::super::pool::{RoutePool, RoutePoolFailure, RouteService, resolve};
use super::super::presentation::RouteStartupPhase;
use super::super::transport::startup_rejection_retryable;
use super::core::Context;
use super::*;

/// The phase a startup scope reports once it stopped for `reason`: a
/// cancellation, deadline, revocation or unconfirmed cleanup has its own;
/// every other stop is `Failed`.
#[export]
pub fn route_startup_terminal_phase(reason: ProviderStartupFailure) -> RouteStartupPhase {
    match reason {
        ProviderStartupFailure::Cancelled => RouteStartupPhase::Cancelled,
        ProviderStartupFailure::Deadline => RouteStartupPhase::Expired,
        ProviderStartupFailure::Revoked => RouteStartupPhase::Revoked,
        ProviderStartupFailure::CleanupUnconfirmed => RouteStartupPhase::CleanupUnconfirmed,
        _ => RouteStartupPhase::Failed,
    }
}

/// Whether a startup scope's stop for `next` replaces its current stop, if
/// any. Stops are sticky: the first wins, except that an unconfirmed cleanup
/// replaces any other stop once.
#[export]
pub fn route_startup_stop_replaces(
    current: Option<ProviderStartupFailure>,
    next: ProviderStartupFailure,
) -> bool {
    match current {
        None => true,
        Some(current) => {
            next == ProviderStartupFailure::CleanupUnconfirmed
                && current != ProviderStartupFailure::CleanupUnconfirmed
        }
    }
}

/// Candidate indices in configured order, physical duplicates once.
pub(super) fn distinct_by_identity(pool: &RoutePool) -> Vec<i32> {
    let mut seen: Vec<&str> = Vec::new();
    let mut order = Vec::new();
    for (index, candidate) in pool.candidates.iter().enumerate() {
        if !seen.contains(&candidate.identity.as_str()) {
            seen.push(&candidate.identity);
            order.push(index as i32);
        }
    }
    order
}

impl Context<'_> {
    pub(super) fn scope_index(&self, scope: i64) -> Option<usize> {
        self.state
            .scopes
            .iter()
            .position(|entry| entry.scope == scope)
    }

    pub(super) fn open_scope(
        &mut self,
        scope: i64,
        instance_id: &str,
        service: RouteService,
        deadline_ms: Option<i64>,
        skip: Vec<String>,
    ) {
        if scope < 0 || self.scope_index(scope).is_some() {
            return;
        }
        let pool = self
            .settings()
            .and_then(|settings| settings.pool(instance_id, service));
        let deadline_ms = deadline_ms.unwrap_or(self.now.saturating_add(STARTUP_DEADLINE_MS));
        let index = self.push_scope(
            scope,
            RouteScopeOwner::Host,
            pool,
            instance_id,
            service,
            deadline_ms,
            skip,
        );
        if self.state.scopes[index].stopped.is_none()
            && self.routing(service).granularity == Granularity::PerService
        {
            self.per_service_scope(index);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn push_scope(
        &mut self,
        scope: i64,
        owner: RouteScopeOwner,
        pool: Option<RoutePool>,
        instance_id: &str,
        service: RouteService,
        deadline_ms: i64,
        skip: Vec<String>,
    ) -> usize {
        // An instance that is gone, ambiguous or of another service has no
        // pool: the scope is revoked at once (Android's capture fails).
        let (pool, stopped) = match pool {
            Some(pool) if pool.candidates.len() <= MAX_PROVIDER_ROUTES => (pool, None),
            Some(pool) => (pool, Some(ProviderStartupFailure::ChoiceRequired)),
            None => (
                RoutePool {
                    instance_id: instance_id.to_owned(),
                    service,
                    proof: String::new(),
                    candidates: Vec::new(),
                },
                Some(ProviderStartupFailure::Revoked),
            ),
        };
        let count = pool.candidates.len();
        self.state.scopes.push(RouteScopeState {
            scope,
            owner,
            pool,
            deadline_ms,
            skip,
            selected: None,
            admitted: false,
            stopped: None,
            exhausted: false,
            progress: Context::progress_idle(count),
            walk: None,
        });
        let index = self.state.scopes.len() - 1;
        if let Some(reason) = stopped {
            self.stop(index, StartupRejection::of(reason));
        }
        index
    }

    /// `PerService`: a scope uses a selection a run holds instead of walking;
    /// otherwise setups must agree on their first route and the walk is
    /// limited to routes every setup configures (UX-014, D2, D5).
    fn per_service_scope(&mut self, index: usize) {
        let service = self.state.scopes[index].pool.service;
        let held = self
            .state
            .selections
            .iter()
            .find(|selection| selection.service == service)
            .filter(|_| self.selection_held(service))
            .map(|selection| selection.candidate.configuration.clone());
        if let Some(configuration) = held {
            let scope = &mut self.state.scopes[index];
            match scope
                .pool
                .candidates
                .iter()
                .position(|candidate| candidate.configuration == configuration)
            {
                Some(position) => scope.selected = Some(position as i32),
                None => self.stop(
                    index,
                    StartupRejection::of(ProviderStartupFailure::ChoiceRequired),
                ),
            }
            return;
        }
        if !self.service_agreement(service) {
            self.stop(
                index,
                StartupRejection::of(ProviderStartupFailure::ChoiceRequired),
            );
            return;
        }
        let shared = self.shared_configurations(service);
        let scope = &mut self.state.scopes[index];
        for candidate in &scope.pool.candidates {
            if !shared.contains(&candidate.configuration)
                && !scope.skip.contains(&candidate.identity)
            {
                scope.skip.push(candidate.identity.clone());
            }
        }
    }

    pub(super) fn walk(&mut self, scope: i64, mode: WalkMode, read: &OwnerRead) {
        let Some(index) = self.scope_index(scope) else {
            return;
        };
        if self.state.scopes[index].walk.is_some() {
            return;
        }
        match mode {
            WalkMode::ReadOnly => self.start_read_only(index, Some(read), None, false),
            WalkMode::HoldFirst => self.hold_first(index, read),
            WalkMode::HoldExact { proof } => self.hold_exact(index, Some(read), &proof),
        }
    }

    /// Start a read-only walk; `custom` gives a switch's own candidate order
    /// and whether it skipped any.
    pub(super) fn start_read_only(
        &mut self,
        index: usize,
        read: Option<&OwnerRead>,
        custom: Option<(Vec<i32>, bool)>,
        empty_exhausts: bool,
    ) {
        if !self.gate(index, read) {
            self.result_failed(index);
            return;
        }
        let scope = &self.state.scopes[index];
        let fixed = scope.selected;
        let ordered = distinct_by_identity(&scope.pool);
        let (candidates, skipped) = match (custom, fixed) {
            (_, Some(selected)) => (vec![selected], false),
            (Some(custom), None) => custom,
            (None, None) => {
                let filtered: Vec<i32> = ordered
                    .iter()
                    .copied()
                    .filter(|index| {
                        !scope
                            .skip
                            .contains(&scope.pool.candidates[*index as usize].identity)
                    })
                    .collect();
                let skipped = filtered.len() < ordered.len();
                (filtered, skipped)
            }
        };
        self.state.scopes[index].walk = Some(RouteWalkState {
            candidates,
            position: 0,
            current: None,
            fixed: fixed.is_some(),
            skipped,
            last: StartupRejection::of(ProviderStartupFailure::ChoiceRequired),
            attempt: None,
            empty_exhausts,
        });
        self.advance(index);
    }

    fn advance(&mut self, index: usize) {
        loop {
            let walk = self.state.scopes[index]
                .walk
                .as_ref()
                .expect("an active walk");
            if walk.position as usize >= walk.candidates.len() {
                self.end_walk(index);
                return;
            }
            if !self.gate(index, None) {
                self.finish(index);
                return;
            }
            let scope = &mut self.state.scopes[index];
            let walk = scope.walk.as_mut().expect("an active walk");
            let candidate = walk.candidates[walk.position as usize];
            walk.position += 1;
            let entry = scope.pool.candidates[candidate as usize].clone();
            if !entry.available {
                walk.last = StartupRejection::of(ProviderStartupFailure::ConfigurationUnavailable);
                continue;
            }
            self.publish(
                index,
                RouteStartupPhase::Trying,
                Some(candidate + 1),
                Some(Some(entry.name.clone())),
                None,
            );
            self.walk_trying(index, &entry.name);
            if !self.gate(index, None) {
                self.finish(index);
                return;
            }
            let attempt = self.next_id();
            let scope = &mut self.state.scopes[index];
            let walk = scope.walk.as_mut().expect("an active walk");
            walk.attempt = Some(attempt);
            walk.current = Some(candidate);
            let deadline_ms = (!walk.fixed).then_some(scope.deadline_ms);
            let effect = RouteEffect::TryRoute {
                scope: scope.scope,
                attempt,
                instance_id: scope.pool.instance_id.clone(),
                candidate: entry,
                deadline_ms,
            };
            self.emit(effect);
            return;
        }
    }

    fn end_walk(&mut self, index: usize) {
        let scope = &mut self.state.scopes[index];
        if scope.stopped.is_none() {
            let walk = scope.walk.as_ref().expect("an active walk");
            let last = walk.last;
            // Every remaining configured route failed availability, or a
            // switch already tried each one: no configured route is working.
            if !walk.candidates.is_empty() && startup_rejection_retryable(last)
                || walk.candidates.is_empty() && (walk.skipped || walk.empty_exhausts)
            {
                scope.exhausted = true;
            }
            self.stop(index, last);
        }
        self.finish(index);
    }

    pub(super) fn attempt_result(
        &mut self,
        scope: i64,
        attempt: i64,
        outcome: AttemptOutcome,
        read: &OwnerRead,
    ) {
        let Some(index) = self.scope_index(scope) else {
            return;
        };
        let Some(walk) = self.state.scopes[index].walk.as_mut() else {
            return;
        };
        if walk.attempt != Some(attempt) {
            return;
        }
        walk.attempt = None;
        let fixed = walk.fixed;
        let current = walk.current.expect("a tried candidate");
        if !self.gate(index, Some(read)) {
            self.finish(index);
            return;
        }
        match outcome {
            AttemptOutcome::Admitted | AttemptOutcome::RequiresMutation => {
                let admitted = outcome == AttemptOutcome::Admitted;
                if !self.bind(index, current, admitted) {
                    self.finish(index);
                    return;
                }
                let phase = if admitted {
                    RouteStartupPhase::Selected
                } else {
                    RouteStartupPhase::HeldForMutation
                };
                self.publish(index, phase, None, None, None);
                if !self.gate(index, None) {
                    self.finish(index);
                    return;
                }
                self.state.scopes[index].walk = None;
                let candidate = self.state.scopes[index].pool.candidates[current as usize].clone();
                self.deliver(
                    index,
                    if admitted {
                        ScopeOutcome::Ready { candidate }
                    } else {
                        ScopeOutcome::HeldForMutation { candidate }
                    },
                );
            }
            AttemptOutcome::Rejected { rejection } => {
                self.state.scopes[index]
                    .walk
                    .as_mut()
                    .expect("an active walk")
                    .last = rejection;
                if fixed || !startup_rejection_retryable(rejection) {
                    self.stop(index, rejection);
                    self.finish(index);
                    return;
                }
                self.walk_rejected(index, current);
                self.advance(index);
            }
        }
    }

    /// Android's `holdForMutation`: hold an exact candidate without a
    /// provider read.
    fn hold_exact(&mut self, index: usize, read: Option<&OwnerRead>, proof: &str) {
        if !self.gate(index, read) {
            self.result_failed(index);
            return;
        }
        let scope = &self.state.scopes[index];
        if scope
            .selected
            .is_some_and(|selected| scope.pool.candidates[selected as usize].proof != proof)
        {
            self.stop(index, StartupRejection::of(ProviderStartupFailure::Revoked));
            self.result_failed(index);
            return;
        }
        let candidate = match resolve(&scope.pool, Some(proof)) {
            Ok(candidate) => candidate as i32,
            Err(failure) => {
                let reason = if failure == RoutePoolFailure::ProfileMissing {
                    ProviderStartupFailure::ConfigurationUnavailable
                } else {
                    ProviderStartupFailure::Revoked
                };
                self.stop(index, StartupRejection::of(reason));
                self.result_failed(index);
                return;
            }
        };
        if !self.gate(index, None) || !self.bind(index, candidate, false) {
            self.result_failed(index);
            return;
        }
        let name = self.state.scopes[index].pool.candidates[candidate as usize]
            .name
            .clone();
        self.publish(
            index,
            RouteStartupPhase::HeldForMutation,
            Some(candidate + 1),
            Some(Some(name)),
            None,
        );
        if !self.gate(index, None) {
            self.result_failed(index);
            return;
        }
        let candidate = self.state.scopes[index].pool.candidates[candidate as usize].clone();
        self.deliver(index, ScopeOutcome::HeldForMutation { candidate });
    }

    /// Android's `holdFirstForMutation`.
    fn hold_first(&mut self, index: usize, read: &OwnerRead) {
        let scope = &self.state.scopes[index];
        let proof = scope
            .selected
            .map(|selected| scope.pool.candidates[selected as usize].proof.clone())
            .or_else(|| {
                scope
                    .pool
                    .candidates
                    .first()
                    .map(|candidate| candidate.proof.clone())
            });
        if let Some(proof) = proof {
            self.hold_exact(index, Some(read), &proof);
            return;
        }
        if self.gate(index, Some(read)) {
            self.stop(
                index,
                StartupRejection::of(ProviderStartupFailure::ChoiceRequired),
            );
        }
        self.result_failed(index);
    }

    /// Whether the scope may continue: not stopped, not past its deadline
    /// without a selection, and its captured pool is still the current one.
    pub(super) fn gate(&mut self, index: usize, read: Option<&OwnerRead>) -> bool {
        let scope = &self.state.scopes[index];
        if scope.stopped.is_some() {
            return false;
        }
        if scope.selected.is_none() && self.now >= scope.deadline_ms {
            self.stop(
                index,
                StartupRejection::of(ProviderStartupFailure::Deadline),
            );
            return false;
        }
        if let Some(read) = read
            && !self.read_current(index, read)
        {
            self.stop(index, StartupRejection::of(ProviderStartupFailure::Revoked));
            return false;
        }
        true
    }

    fn read_current(&self, index: usize, read: &OwnerRead) -> bool {
        let scope = &self.state.scopes[index];
        match read {
            OwnerRead::Failed => false,
            OwnerRead::Cancelled => true,
            OwnerRead::Snapshot { .. } | OwnerRead::Unchanged => self
                .settings()
                .and_then(|settings| settings.pool(&scope.pool.instance_id, scope.pool.service))
                .is_some_and(|pool| pool.proof == scope.pool.proof),
        }
    }

    fn bind(&mut self, index: usize, candidate: i32, validated: bool) -> bool {
        let scope = &mut self.state.scopes[index];
        if scope.stopped.is_some() || scope.selected.is_none() && self.now >= scope.deadline_ms {
            if scope.stopped.is_none() {
                self.stop(
                    index,
                    StartupRejection::of(ProviderStartupFailure::Deadline),
                );
            }
            return false;
        }
        scope.selected = Some(candidate);
        scope.admitted = scope.admitted || validated;
        true
    }

    /// Stops are sticky ([`route_startup_stop_replaces`]), and a deadline
    /// never stops a selected scope.
    pub(super) fn stop(&mut self, index: usize, rejection: StartupRejection) {
        let scope = &mut self.state.scopes[index];
        if rejection.reason == ProviderStartupFailure::Deadline && scope.selected.is_some() {
            return;
        }
        if route_startup_stop_replaces(
            scope.stopped.map(|stopped| stopped.reason),
            rejection.reason,
        ) {
            scope.stopped = Some(rejection);
        }
        let reason = scope.stopped.expect("a stop").reason;
        self.publish(
            index,
            route_startup_terminal_phase(reason),
            None,
            None,
            Some(reason),
        );
        let scope = self.state.scopes[index].scope;
        self.emit(RouteEffect::CancelAttempts { scope });
    }

    fn publish(
        &mut self,
        index: usize,
        phase: RouteStartupPhase,
        ordinal: Option<i32>,
        route: Option<Option<FailureRoute>>,
        failure: Option<ProviderStartupFailure>,
    ) {
        let scope = &mut self.state.scopes[index];
        let terminal = scope.stopped.map(|stopped| stopped.reason);
        let progress = RouteStartupProgress {
            phase: terminal.map(route_startup_terminal_phase).unwrap_or(phase),
            ordinal: ordinal.unwrap_or(scope.progress.ordinal),
            count: scope.pool.candidates.len() as i32,
            route: route.unwrap_or_else(|| scope.progress.route.clone()),
            failure: terminal.or(failure),
            exhausted: scope.exhausted,
        };
        scope.progress = progress.clone();
        if scope.owner == RouteScopeOwner::Host {
            let scope = scope.scope;
            self.emit(RouteEffect::Progress { scope, progress });
        }
    }

    /// The route last tried, or the first configured one.
    pub(super) fn attempted_route(&self, index: usize) -> Option<FailureRoute> {
        let scope = &self.state.scopes[index];
        usize::try_from(scope.progress.ordinal - 1)
            .ok()
            .and_then(|position| scope.pool.candidates.get(position))
            .or_else(|| scope.pool.candidates.first())
            .map(|candidate| candidate.name.clone())
    }

    fn finish(&mut self, index: usize) {
        self.state.scopes[index].walk = None;
        self.result_failed(index);
    }

    fn result_failed(&mut self, index: usize) {
        let scope = &self.state.scopes[index];
        let outcome = ScopeOutcome::Failed {
            rejection: scope.stopped.expect("a stopped scope"),
            exhausted: scope.exhausted,
            route: self.attempted_route(index),
        };
        self.deliver(index, outcome);
    }

    fn deliver(&mut self, index: usize, outcome: ScopeOutcome) {
        let scope = &self.state.scopes[index];
        match scope.owner {
            RouteScopeOwner::Host => {
                let (id, service) = (scope.scope, scope.pool.service);
                if let ScopeOutcome::Ready { candidate }
                | ScopeOutcome::HeldForMutation { candidate } = &outcome
                    && self.routing(service).granularity == Granularity::PerService
                {
                    let candidate = candidate.clone();
                    self.select_service(service, &candidate);
                }
                self.emit(RouteEffect::ScopeResult { scope: id, outcome });
            }
            RouteScopeOwner::Switch { run, switch } => {
                let id = scope.scope;
                self.switch_walk_done(run, switch, id, outcome);
            }
        }
    }

    fn walk_trying(&mut self, index: usize, name: &FailureRoute) {
        if let RouteScopeOwner::Switch { run, switch } = self.state.scopes[index].owner {
            self.switch_trying(run, switch, self.state.scopes[index].scope, name.clone());
        }
    }

    fn walk_rejected(&mut self, index: usize, candidate: i32) {
        if let RouteScopeOwner::Switch { run, switch } = self.state.scopes[index].owner {
            let scope = &self.state.scopes[index];
            let configuration = scope.pool.candidates[candidate as usize]
                .configuration
                .clone();
            let id = scope.scope;
            self.switch_rejected(run, switch, id, &configuration);
        }
    }

    pub(super) fn close_scope(&mut self, scope: i64) {
        let Some(index) = self.scope_index(scope) else {
            return;
        };
        self.stop(
            index,
            StartupRejection::of(ProviderStartupFailure::Cancelled),
        );
        if self.state.scopes[index].walk.is_some() {
            self.finish(index);
        }
        if let Some(index) = self.scope_index(scope) {
            self.state.scopes.remove(index);
        }
    }
}
