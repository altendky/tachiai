//! The engine's entry points, event dispatch, transports and wake-ups.

use crate::export;

use super::super::pool::{RouteChoice, RouteConfig, RouteService, RouteSettings};
use super::super::presentation::{RouteStartupPhase, RouteStartupProgress};
use super::*;

/// Apply steps to an engine (`None` for a new one). `capabilities` are the
/// platform's and replace the state's; each step's effects come in the order
/// the host must carry them out, then the answers to its queries.
#[export]
pub fn route_engine_apply(
    capabilities: RoutingCapabilities,
    state: Option<RouteEngineState>,
    steps: Vec<RouteStep>,
) -> RouteEngineApplied {
    let mut state = state.unwrap_or_else(|| RouteEngineState {
        capabilities,
        settings: None,
        last_now_ms: None,
        next_id: 1,
        wake_ms: None,
        scopes: Vec::new(),
        bindings: Vec::new(),
        selections: Vec::new(),
        runs: Vec::new(),
        transports: Vec::new(),
    });
    state.capabilities = capabilities;
    let results = steps
        .into_iter()
        .map(|step| {
            let mut context = Context::new(&mut state, step.now_ms);
            context.handle(step.event);
            context.schedule_wake();
            let effects = context.effects;
            let answers = step
                .queries
                .into_iter()
                .map(|query| route_for(state.clone(), query))
                .collect();
            RouteStepResult { effects, answers }
        })
        .collect();
    RouteEngineApplied { state, results }
}

/// Run steps on a new engine and return only their results: the form of the
/// conformance vectors.
#[export]
pub fn route_engine_run(
    capabilities: RoutingCapabilities,
    steps: Vec<RouteStep>,
) -> Vec<RouteStepResult> {
    route_engine_apply(capabilities, None, steps).results
}

pub(super) struct Context<'a> {
    pub(super) state: &'a mut RouteEngineState,
    pub(super) now: i64,
    pub(super) effects: Vec<RouteEffect>,
    settings_changed: bool,
}

impl<'a> Context<'a> {
    fn new(state: &'a mut RouteEngineState, now: i64) -> Self {
        Self {
            state,
            now,
            effects: Vec::new(),
            settings_changed: false,
        }
    }

    pub(super) fn emit(&mut self, effect: RouteEffect) {
        self.effects.push(effect);
    }

    pub(super) fn next_id(&mut self) -> i64 {
        let id = self.state.next_id;
        self.state.next_id += 1;
        id
    }

    pub(super) fn routing(&self, service: RouteService) -> ServiceRouting {
        self.state.capabilities.of(service)
    }

    pub(super) fn settings(&self) -> Option<&RouteSettings> {
        self.state.settings.as_ref()
    }

    /// A snapshot replaces the settings; other reads keep them.
    pub(super) fn observe(&mut self, read: &OwnerRead) {
        if let OwnerRead::Snapshot { settings } = read
            && self.state.settings.as_ref() != Some(settings)
        {
            self.state.settings = Some(settings.clone());
            self.settings_changed = true;
        }
    }

    fn handle(&mut self, event: RouteEvent) {
        // A clock that went backwards retires pending recovery work; it is
        // never extended (Android's FeedAutoRecoveryState).
        if self.state.last_now_ms.is_some_and(|last| self.now < last) {
            self.retire_recovery_work();
        } else {
            self.state.last_now_ms = Some(self.now);
        }
        match event {
            RouteEvent::SettingsObserved { read } => {
                self.observe(&read);
                self.settings_read(&read);
            }
            RouteEvent::ProfileDeleted { route_id } => {
                if let Some(mut settings) = self.state.settings.clone() {
                    for instance in &mut settings.instances {
                        for route in &mut instance.routes {
                            if route.choice
                                == (RouteChoice::Saved {
                                    route_id: route_id.clone(),
                                })
                            {
                                route.config = RouteConfig::Missing;
                            }
                        }
                    }
                    let read = OwnerRead::Snapshot { settings };
                    self.observe(&read);
                    self.settings_read(&read);
                }
            }
            RouteEvent::ScopeOpened {
                scope,
                instance_id,
                service,
                deadline_ms,
                skip,
            } => self.open_scope(scope, &instance_id, service, deadline_ms, skip),
            RouteEvent::ScopeWalk { scope, mode, read } => {
                self.observe(&read);
                self.walk(scope, mode, &read);
            }
            RouteEvent::ScopeGate { scope, read } => {
                self.observe(&read);
                if let Some(index) = self.scope_index(scope) {
                    self.gate(index, Some(&read));
                }
            }
            RouteEvent::AttemptResult {
                scope,
                attempt,
                outcome,
                read,
            } => {
                self.observe(&read);
                self.attempt_result(scope, attempt, outcome, &read);
            }
            RouteEvent::ScopeCancelled { scope } => {
                if let Some(index) = self.scope_index(scope) {
                    self.stop(
                        index,
                        StartupRejection::of(ProviderStartupFailure::Cancelled),
                    );
                }
            }
            RouteEvent::ScopeCleanupUnconfirmed { scope } => {
                if let Some(index) = self.scope_index(scope) {
                    self.stop(
                        index,
                        StartupRejection::of(ProviderStartupFailure::CleanupUnconfirmed),
                    );
                }
            }
            RouteEvent::ScopeClosed { scope } => self.close_scope(scope),
            RouteEvent::BindingOpened {
                binding,
                instance_id,
                service,
                expected,
            } => self.open_binding(binding, instance_id, service, expected),
            RouteEvent::BindingChecked {
                binding,
                read,
                remain_active,
            } => {
                self.observe(&read);
                self.check_binding(binding, &read, remain_active);
            }
            RouteEvent::BindingClosed { binding } => {
                self.state.bindings.retain(|entry| entry.binding != binding);
            }
            RouteEvent::PlaybackStarted {
                run,
                feeds,
                scopes,
                read,
            } => {
                self.observe(&read);
                self.start_playback(run, feeds, scopes, &read);
            }
            RouteEvent::PlaybackPaused { run, paused } => self.pause(run, paused),
            RouteEvent::FeedReady { run, feed } => self.feed_ready(run, feed),
            RouteEvent::FeedFailed { run, feed, failure } => self.feed_failed(run, feed, failure),
            RouteEvent::FeedHealthy {
                run,
                feed,
                sustained,
            } => self.feed_healthy(run, feed, sustained),
            RouteEvent::UserRetry { run, feed } => self.user_retry(run, feed),
            RouteEvent::StreamRemoved { run, feed } => self.stream_removed(run, feed),
            RouteEvent::PlaybackStopped { run } => self.stop_playback(run),
            RouteEvent::FeedsRetired {
                run,
                switch,
                confirmed,
            } => self.feeds_retired(run, switch, confirmed),
            RouteEvent::RouteStopped { route, confirmed } => self.route_stopped(&route, confirmed),
            RouteEvent::RouteStarted { route, ok } => self.route_started(&route, ok),
            RouteEvent::ScopeCleanupReady {
                switch,
                instance_id,
                admission,
            } => self.scope_cleanup_ready(switch, &instance_id, admission),
            RouteEvent::SharedRouteApplied { run, switch, ok } => {
                self.shared_route_applied(run, switch, ok)
            }
            RouteEvent::Tick => self.tick(),
        }
        if std::mem::take(&mut self.settings_changed) {
            self.settings_changed_everywhere();
        }
    }

    fn tick(&mut self) {
        for index in 0..self.state.scopes.len() {
            let scope = &self.state.scopes[index];
            if scope.stopped.is_none() && scope.selected.is_none() && self.now >= scope.deadline_ms
            {
                self.stop(
                    index,
                    StartupRejection::of(ProviderStartupFailure::Deadline),
                );
            }
        }
        self.tick_runs();
    }

    /// Emit the earliest pending deadline when it changed.
    pub(super) fn schedule_wake(&mut self) {
        let scopes = self
            .state
            .scopes
            .iter()
            .filter(|scope| scope.stopped.is_none() && scope.selected.is_none())
            .map(|scope| scope.deadline_ms);
        let runs = self.state.runs.iter().flat_map(|run| {
            run.applying
                .iter()
                .map(|apply| apply.deadline_ms)
                .chain(run.switch.as_ref().and_then(|switch| switch.deadline_ms))
        });
        let earliest = scopes.chain(runs).min();
        if earliest != self.state.wake_ms {
            self.state.wake_ms = earliest;
            if let Some(at_ms) = earliest {
                self.emit(RouteEffect::ScheduleWake { at_ms });
            }
        }
    }

    // Transports

    /// Add a holder to a route; the first holder starts it. Returns whether
    /// it was started.
    pub(super) fn hold(&mut self, route: &str, holder: RouteHolder) -> bool {
        match self
            .state
            .transports
            .iter_mut()
            .find(|transport| transport.route == route)
        {
            Some(transport) => {
                if !transport.holders.contains(&holder) {
                    transport.holders.push(holder);
                }
                false
            }
            None => {
                self.state.transports.push(RouteTransport {
                    route: route.to_owned(),
                    holders: vec![holder],
                });
                self.emit(RouteEffect::StartRoute {
                    route: route.to_owned(),
                });
                true
            }
        }
    }

    /// Remove a holder; the last holder stops the route. Returns whether it
    /// was stopped.
    pub(super) fn release(&mut self, route: &str, holder: RouteHolder) -> bool {
        let Some(index) = self
            .state
            .transports
            .iter()
            .position(|transport| transport.route == route)
        else {
            return false;
        };
        let transport = &mut self.state.transports[index];
        transport.holders.retain(|entry| *entry != holder);
        if transport.holders.is_empty() {
            self.state.transports.remove(index);
            self.emit(RouteEffect::StopRoute {
                route: route.to_owned(),
            });
            true
        } else {
            false
        }
    }

    pub(super) fn progress_idle(count: usize) -> RouteStartupProgress {
        RouteStartupProgress {
            phase: RouteStartupPhase::Idle,
            ordinal: 0,
            count: count as i32,
            route: None,
            failure: None,
            exhausted: false,
        }
    }
}
