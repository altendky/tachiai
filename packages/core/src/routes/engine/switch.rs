//! Automatic route recovery's switch sequence (R8–R10), ported from
//! `PrototypeActivity.kt`'s orchestration, with configuration changes (R12)
//! and group keys (D3). Each step is an effect; the next waits for its
//! completion event.

use crate::feed::{FeedFailure, provider_startup_feed_failure};

use super::super::pool::RoutePool;
use super::super::{
    SCOPE_CLEANUP_WAIT_MS, SHARED_ROUTE_APPLY_MS, STARTUP_DEADLINE_MS, SWITCH_FEED_CLEANUP_MS,
};
use super::core::Context;
use super::query::change_notice;
use super::run::provider;
use super::scope::distinct_by_identity;
use super::*;

enum SwitchEnd {
    Ready,
    Exhausted,
    Stopped {
        rejection: StartupRejection,
        route: Option<FailureRoute>,
        /// A walk's own rejection: the feed keeps the provider's reason.
        startup: bool,
    },
}

impl Context<'_> {
    fn switch_mut(&mut self, run: usize) -> &mut RouteSwitchState {
        self.state.runs[run]
            .switch
            .as_mut()
            .expect("an active switch")
    }

    fn switch_ref(&self, run: usize) -> &RouteSwitchState {
        self.state.runs[run]
            .switch
            .as_ref()
            .expect("an active switch")
    }

    fn switch_run(&self, switch: i64) -> Option<usize> {
        self.state.runs.iter().position(|run| {
            run.switch
                .as_ref()
                .is_some_and(|entry| entry.switch == switch)
        })
    }

    /// R8: start a switch for the failed (or, with a change, playing) feed's
    /// group, or queue it behind the active switch.
    pub(super) fn begin_switch(&mut self, run: usize, feed: i64, change: Option<RouteChange>) {
        let state = &self.state.runs[run];
        let Some(entry) = state.feeds.iter().find(|entry| entry.feed == feed) else {
            return;
        };
        let Some(owner) = state
            .owners
            .iter()
            .find(|owner| owner.instance_id == entry.instance_id)
            .cloned()
        else {
            return;
        };
        if state.switch.is_some() {
            let state = &mut self.state.runs[run];
            if !state.pending.iter().any(|pending| pending.feed == feed) {
                state.pending.push(RoutePendingSwitch { feed, change });
            }
            return;
        }
        let reason = match change.as_ref().map(|change| change.change) {
            Some(RouteChangeKind::Edited) => RouteSwitchReason::RouteEdited,
            Some(RouteChangeKind::Removed) => RouteSwitchReason::RouteRemoved,
            None => RouteSwitchReason::Feed {
                reason: entry
                    .failure
                    .as_ref()
                    .map_or(FeedFailureReason::NetworkFailed, |failure| failure.reason),
            },
        };
        let service = entry.service;
        let instance_id = entry.instance_id.clone();
        let pending: Vec<i64> = state.pending.iter().map(|pending| pending.feed).collect();
        // Only playing, preparing or automatically recovering feeds move; a
        // feed stopped for another reason keeps its own failure and action.
        let feeds: Vec<i64> = self
            .group_feeds(run, &instance_id)
            .into_iter()
            .filter(|candidate| {
                *candidate == feed
                    || pending.contains(candidate)
                    || state.feeds.iter().any(|entry| {
                        entry.feed == *candidate
                            && !entry.waiting
                            && (entry.failure.is_none() || entry.automatic_pending)
                    })
            })
            .collect();
        let mut instances = vec![instance_id];
        for moved in &feeds {
            if let Some(entry) = state.feeds.iter().find(|entry| entry.feed == *moved)
                && !instances.contains(&entry.instance_id)
            {
                instances.push(entry.instance_id.clone());
            }
        }
        let previous: Vec<RouteOwner> = instances
            .iter()
            .filter_map(|id| state.owners.iter().find(|owner| owner.instance_id == *id))
            .cloned()
            .collect();
        let key = service.name();
        let (from, from_ordinal, skip) = match change {
            None => (
                Some(owner.candidate.name.clone()),
                Some(owner.candidate.ordinal),
                self.state.runs[run]
                    .passes
                    .automatic(key, &owner.candidate.configuration),
            ),
            // The changed route is not added to the pass: its old
            // configuration no longer exists.
            Some(_) => (None, None, self.state.runs[run].passes.failed(key)),
        };
        self.start_switch(
            run,
            RouteSwitchState {
                switch: 0,
                service,
                feeds,
                instances,
                previous,
                from,
                from_ordinal,
                skip,
                reason,
                manual: false,
                change,
                edited_failed: false,
                step: RouteSwitchStep::Retiring,
                deadline_ms: None,
                awaiting: Vec::new(),
                instance: 0,
                scope: None,
                chosen: Vec::new(),
                walked: None,
                trying: None,
                started: Vec::new(),
            },
        );
    }

    /// R10 step 1: retire the moving feeds.
    pub(super) fn start_switch(&mut self, run: usize, mut switch: RouteSwitchState) {
        switch.switch = self.next_id();
        let deadline_ms = self.now.saturating_add(SWITCH_FEED_CLEANUP_MS);
        switch.deadline_ms = Some(deadline_ms);
        switch.step = RouteSwitchStep::Retiring;
        let feeds = switch.feeds.clone();
        let id = switch.switch;
        let state = &mut self.state.runs[run];
        state
            .pending
            .retain(|pending| !feeds.contains(&pending.feed));
        let mut playing = Vec::new();
        for entry in state
            .feeds
            .iter_mut()
            .filter(|entry| feeds.contains(&entry.feed))
        {
            if entry.failure.is_none() {
                playing.push(entry.feed);
            }
            entry.route_try = None;
            entry.exhausted = None;
            entry.retrying = false;
            entry.automatic_pending = false;
            entry.failure = Some(FeedFailure::new(FeedFailureReason::RouteSwitching));
        }
        state.switch = Some(switch);
        let run_id = state.run;
        if !playing.is_empty() {
            self.emit(RouteEffect::FailFeeds {
                run: run_id,
                feeds: playing,
                failure: FeedFailure::new(FeedFailureReason::RouteSwitching),
            });
        }
        self.emit(RouteEffect::RetireFeeds {
            run: run_id,
            switch: id,
            feeds,
            deadline_ms,
        });
    }

    /// R10 step 2: close the switched-away routes nothing outside the group
    /// uses, and retire the instances' startup scopes.
    pub(super) fn feeds_retired(&mut self, run: i64, switch: i64, confirmed: bool) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        let state = &self.state.runs[index];
        if !state
            .switch
            .as_ref()
            .is_some_and(|entry| entry.switch == switch && entry.step == RouteSwitchStep::Retiring)
        {
            return;
        }
        if !confirmed {
            self.stop_viewer_cleanup(index);
            return;
        }
        let switch = self.switch_ref(index);
        let (feeds, instances) = (switch.feeds.clone(), switch.instances.clone());
        let outside: Vec<String> = state
            .feeds
            .iter()
            .filter(|feed| !feeds.contains(&feed.feed))
            .filter_map(|feed| {
                state
                    .owners
                    .iter()
                    .find(|owner| owner.instance_id == feed.instance_id)
            })
            .map(|owner| owner.candidate.configuration.clone())
            .collect();
        let mut closing: Vec<String> = Vec::new();
        for owner in state
            .owners
            .iter()
            .filter(|owner| instances.contains(&owner.instance_id))
        {
            let route = &owner.candidate.configuration;
            if !outside.contains(route) && !closing.contains(route) {
                closing.push(route.clone());
            }
        }
        let state = &mut self.state.runs[index];
        state
            .owners
            .retain(|owner| !instances.contains(&owner.instance_id));
        state.holds.retain(|route| !closing.contains(route));
        let mut awaiting = Vec::new();
        for route in closing {
            if self.release(&route, RouteHolder::Run { run }) {
                awaiting.push(route);
            }
        }
        self.emit(RouteEffect::RetireScopes {
            run,
            instance_ids: instances,
        });
        let switch = self.switch_mut(index);
        switch.step = RouteSwitchStep::Stopping;
        switch.deadline_ms = None;
        switch.awaiting = awaiting;
        if switch.awaiting.is_empty() {
            self.read_step(index);
        }
    }

    pub(super) fn route_stopped(&mut self, route: &str, confirmed: bool) {
        for index in 0..self.state.runs.len() {
            let Some(switch) = self.state.runs[index].switch.as_mut() else {
                continue;
            };
            if switch.step != RouteSwitchStep::Stopping
                || !switch.awaiting.iter().any(|entry| entry == route)
            {
                continue;
            }
            if !confirmed {
                self.stop_viewer_cleanup(index);
                continue;
            }
            switch.awaiting.retain(|entry| entry != route);
            if switch.awaiting.is_empty() {
                self.read_step(index);
            }
        }
    }

    /// R10 step 3: a fresh owner read.
    fn read_step(&mut self, run: usize) {
        let switch = self.switch_mut(run);
        switch.step = RouteSwitchStep::Reading;
        let id = switch.switch;
        self.emit(RouteEffect::ReadSettings { switch: id });
    }

    pub(super) fn settings_read(&mut self, read: &OwnerRead) {
        for index in 0..self.state.runs.len() {
            if !self.state.runs[index]
                .switch
                .as_ref()
                .is_some_and(|switch| switch.step == RouteSwitchStep::Reading)
            {
                continue;
            }
            match read {
                OwnerRead::Failed => self.finish_switch_stopped(
                    index,
                    StartupRejection::of(ProviderStartupFailure::Revoked),
                    None,
                    false,
                ),
                OwnerRead::Cancelled => self.finish_switch_stopped(
                    index,
                    StartupRejection::of(ProviderStartupFailure::Cancelled),
                    None,
                    false,
                ),
                // R12: a changed pool no longer stops the switch with
                // Revoked; it walks the current list. A removed provider
                // stops its feeds.
                OwnerRead::Snapshot { .. } | OwnerRead::Unchanged => {
                    if self.drop_removed_instances(index) {
                        self.cleanup_step(index, 0);
                    }
                }
            }
        }
    }

    /// Stop the feeds of instances no longer in the settings. Returns whether
    /// the switch continues.
    fn drop_removed_instances(&mut self, run: usize) -> bool {
        let switch = self.switch_ref(run);
        let service = switch.service;
        let removed: Vec<String> = switch
            .instances
            .iter()
            .filter(|id| {
                self.settings()
                    .and_then(|settings| settings.pool(id, service))
                    .is_none()
            })
            .cloned()
            .collect();
        for instance_id in &removed {
            self.provider_removed(run, instance_id);
        }
        self.switch_mut(run)
            .chosen
            .retain(|owner| !removed.contains(&owner.instance_id));
        let switch = self.switch_ref(run);
        if switch.feeds.is_empty() || switch.instances.is_empty() {
            self.drop_switch_scope(run);
            self.state.runs[run].switch = None;
            self.after_switch(run);
            return false;
        }
        true
    }

    /// Continue at an instance index after removed instances were dropped:
    /// walk it again (its list changed), wait for its cleanup, or start the
    /// routes chosen when none is left to walk.
    fn continue_at(&mut self, run: usize, instance: usize, walk_again: bool) {
        let switch = self.switch_ref(run);
        let (count, chosen) = (switch.instances.len(), switch.chosen.len());
        if instance < count && chosen == instance {
            if walk_again {
                self.walk_instance(run, instance);
            } else {
                self.cleanup_step(run, instance);
            }
        } else if instance >= count && chosen == count {
            self.starting_step(run);
        } else {
            // An earlier choice was dropped with its instance: walk again
            // from the first remaining instance.
            self.switch_mut(run).chosen.clear();
            self.cleanup_step(run, 0);
        }
    }

    /// R10 step 4: wait for the instance's previous startup scope's cleanup.
    fn cleanup_step(&mut self, run: usize, instance: usize) {
        let deadline_ms = self.now.saturating_add(SCOPE_CLEANUP_WAIT_MS);
        let switch = self.switch_mut(run);
        switch.step = RouteSwitchStep::AwaitingCleanup;
        switch.instance = instance as i32;
        switch.deadline_ms = Some(deadline_ms);
        let effect = RouteEffect::AwaitScopeCleanup {
            switch: switch.switch,
            instance_id: switch.instances[instance].clone(),
            deadline_ms,
        };
        self.emit(effect);
    }

    pub(super) fn scope_cleanup_ready(
        &mut self,
        switch: i64,
        instance_id: &str,
        admission: CleanupAdmission,
    ) {
        let Some(index) = self.switch_run(switch) else {
            return;
        };
        let entry = self.switch_ref(index);
        if entry.step != RouteSwitchStep::AwaitingCleanup
            || entry
                .instances
                .get(entry.instance as usize)
                .map(String::as_str)
                != Some(instance_id)
        {
            return;
        }
        match admission {
            CleanupAdmission::Ready => {
                let instance = entry.instance as usize;
                self.walk_instance(index, instance);
            }
            CleanupAdmission::CleanupUnconfirmed => self.stop_viewer_cleanup(index),
            CleanupAdmission::Cancelled => self.finish_switch_stopped(
                index,
                StartupRejection::of(ProviderStartupFailure::Cancelled),
                None,
                false,
            ),
        }
    }

    /// R10 step 5 (R2, R9, R12): walk one instance from the top of its
    /// current list.
    fn walk_instance(&mut self, run: usize, instance: usize) {
        let switch = self.switch_ref(run);
        let service = switch.service;
        let instance_id = switch.instances[instance].clone();
        let Some(pool) = self
            .settings()
            .and_then(|settings| settings.pool(&instance_id, service))
        else {
            if self.drop_removed_instances(run) {
                self.continue_at(run, instance, false);
            }
            return;
        };
        let ordered = distinct_by_identity(&pool);
        let configuration = |index: &i32| pool.candidates[*index as usize].configuration.clone();
        let (candidates, skipped, empty_exhausts) = if instance == 0 {
            let mut skip = switch.skip.clone();
            // Every feed in the group moves to one route each instance
            // configures.
            for other in switch.instances.iter().skip(1) {
                let configured: Vec<String> = self
                    .settings()
                    .and_then(|settings| settings.instance(other))
                    .map(|instance| {
                        instance
                            .routes
                            .iter()
                            .map(super::super::pool::configuration)
                            .collect()
                    })
                    .unwrap_or_default();
                for candidate in &pool.candidates {
                    if !configured.contains(&candidate.configuration) {
                        skip.push(candidate.configuration.clone());
                    }
                }
            }
            if self.routing(service).granularity == Granularity::PerService {
                let shared = self.shared_configurations(service);
                for candidate in &pool.candidates {
                    if !shared.contains(&candidate.configuration) {
                        skip.push(candidate.configuration.clone());
                    }
                }
            }
            let mut walk: Vec<i32> = ordered
                .iter()
                .filter(|index| !skip.contains(&configuration(index)))
                .copied()
                .collect();
            let skipped = walk.len() < ordered.len();
            // R12: an edited route is tried first, then the walk continues
            // from the top without it.
            if let Some(RouteChange {
                change: RouteChangeKind::Edited,
                choice,
                ..
            }) = &switch.change
                && !switch.edited_failed
                && let Some(edited) = pool
                    .candidates
                    .iter()
                    .position(|candidate| candidate.choice == *choice)
            {
                let edited = edited as i32;
                let identity = &pool.candidates[edited as usize].identity;
                walk.retain(|index| pool.candidates[*index as usize].identity != *identity);
                walk.insert(0, edited);
            }
            (walk, skipped, switch.change.is_some())
        } else {
            let chosen = switch.chosen[0].candidate.configuration.clone();
            let walk: Vec<i32> = ordered
                .iter()
                .filter(|index| configuration(index) == chosen)
                .copied()
                .collect();
            let skipped = walk.len() < ordered.len();
            (walk, skipped, false)
        };
        let scope = -self.next_id();
        let deadline_ms = self.now.saturating_add(STARTUP_DEADLINE_MS);
        let run_id = self.state.runs[run].run;
        let switch = self.switch_mut(run);
        switch.step = RouteSwitchStep::Walking;
        switch.deadline_ms = None;
        switch.instance = instance as i32;
        switch.scope = Some(scope);
        if instance == 0 {
            switch.walked = Some(pool.clone());
        }
        let owner = RouteScopeOwner::Switch {
            run: run_id,
            switch: switch.switch,
        };
        let index = self.push_scope(
            scope,
            owner,
            Some(pool),
            &instance_id,
            service,
            deadline_ms,
            Vec::new(),
        );
        self.start_read_only(index, None, Some((candidates, skipped)), empty_exhausts);
    }

    /// The first instance's walk names the route being tried.
    pub(super) fn switch_trying(&mut self, run: i64, switch: i64, scope: i64, route: FailureRoute) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        if let Some(entry) = self.state.runs[index].switch.as_mut()
            && entry.switch == switch
            && entry.scope == Some(scope)
            && entry.instance == 0
        {
            entry.trying = Some(route);
        }
    }

    /// R12: an edited route that is tried and fails joins the pass, and the
    /// pane moves on to the ordinary notice.
    pub(super) fn switch_rejected(
        &mut self,
        run: i64,
        switch: i64,
        scope: i64,
        configuration: &str,
    ) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        let state = &mut self.state.runs[index];
        let Some(entry) = state.switch.as_mut() else {
            return;
        };
        if entry.switch != switch || entry.scope != Some(scope) || entry.instance != 0 {
            return;
        }
        let edited = entry
            .change
            .as_ref()
            .is_some_and(|change| change.change == RouteChangeKind::Edited && !entry.edited_failed);
        if edited {
            entry.edited_failed = true;
            let key = entry.service.name();
            state.passes.add(key, configuration);
        }
    }

    pub(super) fn switch_walk_done(
        &mut self,
        run: i64,
        switch: i64,
        scope: i64,
        outcome: ScopeOutcome,
    ) {
        if let Some(index) = self.scope_index(scope) {
            self.state.scopes.remove(index);
        }
        let Some(index) = self.run_index(run) else {
            return;
        };
        let Some(entry) = self.state.runs[index].switch.as_mut() else {
            return;
        };
        if entry.switch != switch || entry.scope != Some(scope) {
            return;
        }
        entry.scope = None;
        let instance = entry.instance as usize;
        let instance_id = entry.instances[instance].clone();
        let service = entry.service;
        match outcome {
            ScopeOutcome::Ready { candidate } | ScopeOutcome::HeldForMutation { candidate } => {
                let pool = self
                    .settings()
                    .and_then(|settings| settings.pool(&instance_id, service))
                    .unwrap_or_else(|| RoutePool {
                        instance_id: instance_id.clone(),
                        service,
                        proof: String::new(),
                        candidates: vec![candidate.clone()],
                    });
                let entry = self.switch_mut(index);
                entry.chosen.push(RouteOwner {
                    instance_id,
                    pool,
                    candidate,
                });
                if instance + 1 < entry.instances.len() {
                    self.cleanup_step(index, instance + 1);
                } else {
                    self.starting_step(index);
                }
            }
            ScopeOutcome::Failed {
                rejection,
                exhausted,
                route,
            } => {
                if rejection.reason == ProviderStartupFailure::Revoked {
                    // R12: the list changed during the walk; walk the new
                    // list.
                    if self.drop_removed_instances(index) {
                        self.continue_at(index, instance, true);
                    }
                    return;
                }
                if instance == 0 && exhausted {
                    self.finish_switch(index, SwitchEnd::Exhausted);
                } else {
                    self.finish_switch(
                        index,
                        SwitchEnd::Stopped {
                            rejection,
                            route,
                            startup: true,
                        },
                    );
                }
            }
        }
    }

    /// R10 step 6: start the chosen routes the run does not already hold.
    fn starting_step(&mut self, run: usize) {
        let id = self.state.runs[run].run;
        let chosen: Vec<String> = self
            .switch_ref(run)
            .chosen
            .iter()
            .map(|owner| owner.candidate.configuration.clone())
            .collect();
        let mut awaiting = Vec::new();
        let mut started = Vec::new();
        for route in chosen {
            if self.state.runs[run].holds.contains(&route) || started.contains(&route) {
                continue;
            }
            self.state.runs[run].holds.push(route.clone());
            started.push(route.clone());
            if self.hold(&route, RouteHolder::Run { run: id }) {
                awaiting.push(route);
            }
        }
        let switch = self.switch_mut(run);
        switch.step = RouteSwitchStep::Starting;
        switch.started = started;
        switch.awaiting = awaiting;
        if switch.awaiting.is_empty() {
            self.apply_step(run);
        }
    }

    pub(super) fn route_started(&mut self, route: &str, ok: bool) {
        for index in 0..self.state.runs.len() {
            let Some(switch) = self.state.runs[index].switch.as_mut() else {
                continue;
            };
            if switch.step != RouteSwitchStep::Starting
                || !switch.awaiting.iter().any(|entry| entry == route)
            {
                continue;
            }
            if !ok {
                self.finish_switch_stopped(
                    index,
                    StartupRejection::of(ProviderStartupFailure::Unknown),
                    None,
                    false,
                );
                continue;
            }
            switch.awaiting.retain(|entry| entry != route);
            if switch.awaiting.is_empty() {
                self.apply_step(index);
            }
        }
    }

    /// R10 step 7: a service with one shared route applies it first.
    fn apply_step(&mut self, run: usize) {
        let id = self.state.runs[run].run;
        let switch = self.switch_ref(run);
        let primary = switch.chosen[0].candidate.clone();
        let diagnostic = RouteDiagnostic {
            end: RouteSwitchEnd::Switched,
            from_ordinal: switch.from_ordinal,
            to_ordinal: Some(primary.ordinal),
            feeds: switch.feeds.clone(),
            reason: switch.reason,
            startup: None,
        };
        let shared = self.routing(switch.service).shared_effective_route;
        self.emit(RouteEffect::Diagnostic {
            run: id,
            diagnostic,
        });
        let deadline_ms = self.now.saturating_add(SHARED_ROUTE_APPLY_MS);
        let switch = self.switch_mut(run);
        switch.trying = Some(primary.name.clone());
        if !shared {
            self.finish_switch(run, SwitchEnd::Ready);
            return;
        }
        switch.step = RouteSwitchStep::Applying;
        switch.deadline_ms = Some(deadline_ms);
        let effect = RouteEffect::ApplySharedRoute {
            run: id,
            switch: Some(switch.switch),
            route: primary.configuration,
            deadline_ms,
        };
        self.emit(effect);
    }

    pub(super) fn switch_shared_applied(&mut self, run: usize, switch: i64, ok: bool) {
        if !self.state.runs[run]
            .switch
            .as_ref()
            .is_some_and(|entry| entry.switch == switch && entry.step == RouteSwitchStep::Applying)
        {
            return;
        }
        if ok {
            self.finish_switch(run, SwitchEnd::Ready);
        } else {
            self.shared_apply_timeout(run);
        }
    }

    fn shared_apply_timeout(&mut self, run: usize) {
        let route = self.switch_ref(run).chosen[0].candidate.name.clone();
        self.finish_switch_stopped(
            run,
            StartupRejection::of(ProviderStartupFailure::Unknown),
            Some(route),
            false,
        );
    }

    pub(super) fn switch_tick(&mut self, run: usize) {
        let Some(switch) = self.state.runs[run].switch.as_ref() else {
            return;
        };
        if !switch
            .deadline_ms
            .is_some_and(|deadline| self.now >= deadline)
        {
            return;
        }
        match switch.step {
            RouteSwitchStep::Retiring => self.stop_viewer_cleanup(run),
            RouteSwitchStep::AwaitingCleanup => self.finish_switch_stopped(
                run,
                StartupRejection::of(ProviderStartupFailure::Cancelled),
                None,
                false,
            ),
            RouteSwitchStep::Applying => self.shared_apply_timeout(run),
            _ => {}
        }
    }

    pub(super) fn finish_switch_stopped(
        &mut self,
        run: usize,
        rejection: StartupRejection,
        route: Option<FailureRoute>,
        startup: bool,
    ) {
        self.finish_switch(
            run,
            SwitchEnd::Stopped {
                rejection,
                route,
                startup,
            },
        );
    }

    fn finish_switch(&mut self, run: usize, end: SwitchEnd) {
        self.drop_switch_scope(run);
        let switch = self.state.runs[run]
            .switch
            .take()
            .expect("an active switch");
        let id = self.state.runs[run].run;
        let moved: Vec<i64> = switch
            .feeds
            .iter()
            .copied()
            .filter(|feed| {
                self.state.runs[run]
                    .feeds
                    .iter()
                    .any(|entry| entry.feed == *feed && entry.failure.is_some())
            })
            .collect();
        match end {
            SwitchEnd::Ready => {
                let state = &mut self.state.runs[run];
                for owner in &switch.chosen {
                    state
                        .owners
                        .retain(|entry| entry.instance_id != owner.instance_id);
                    state.owners.push(owner.clone());
                }
                let primary = switch.chosen[0].candidate.clone();
                let from = super::query::switch_from(&switch);
                let change = change_notice(switch.change.as_ref(), switch.edited_failed);
                for entry in state
                    .feeds
                    .iter_mut()
                    .filter(|entry| moved.contains(&entry.feed))
                {
                    entry.route_try = Some(RouteTry {
                        from: from.clone(),
                        to: primary.name.clone(),
                        change: change.clone(),
                    });
                    entry.retrying = true;
                }
                if self.routing(switch.service).granularity == Granularity::PerService {
                    self.select_service(switch.service, &primary);
                }
                if !moved.is_empty() {
                    self.emit(RouteEffect::RetryFeeds {
                        run: id,
                        feeds: moved,
                        retry: if switch.manual {
                            RetryKind::Manual
                        } else {
                            RetryKind::RouteSwitched
                        },
                    });
                }
            }
            SwitchEnd::Exhausted => {
                self.emit(RouteEffect::Diagnostic {
                    run: id,
                    diagnostic: RouteDiagnostic {
                        end: RouteSwitchEnd::Exhausted,
                        from_ordinal: switch.from_ordinal,
                        to_ordinal: None,
                        feeds: switch.feeds.clone(),
                        reason: switch.reason,
                        startup: None,
                    },
                });
                self.release_started(run, &switch);
                let record = self.next_id();
                let pool = switch
                    .walked
                    .clone()
                    .or_else(|| switch.previous.first().map(|owner| owner.pool.clone()));
                let mut routes: Vec<FailureRoute> = Vec::new();
                for candidate in pool.iter().flat_map(|pool| pool.candidates.iter()) {
                    if !routes.contains(&candidate.name) {
                        routes.push(candidate.name.clone());
                    }
                }
                let state = &mut self.state.runs[run];
                state.records.push(RouteExhaustedRecord {
                    record,
                    service: switch.service,
                    feeds: switch.feeds.clone(),
                    instances: switch.instances.clone(),
                    previous: switch.previous.clone(),
                });
                self.fail_feeds(
                    run,
                    &moved,
                    FeedFailure {
                        routes,
                        ..FeedFailure::new(FeedFailureReason::RoutesExhausted)
                    },
                );
                for entry in self.state.runs[run]
                    .feeds
                    .iter_mut()
                    .filter(|entry| moved.contains(&entry.feed))
                {
                    entry.exhausted = Some(record);
                }
            }
            SwitchEnd::Stopped {
                rejection,
                route,
                startup,
            } => {
                self.emit(RouteEffect::Diagnostic {
                    run: id,
                    diagnostic: RouteDiagnostic {
                        end: RouteSwitchEnd::Stopped,
                        from_ordinal: switch.from_ordinal,
                        to_ordinal: None,
                        feeds: switch.feeds.clone(),
                        reason: switch.reason,
                        startup: Some(rejection.reason),
                    },
                });
                self.release_started(run, &switch);
                let mut groups: Vec<(FeedFailure, Vec<i64>)> = Vec::new();
                for feed in &moved {
                    let instance_id = &self.state.runs[run]
                        .feeds
                        .iter()
                        .find(|entry| entry.feed == *feed)
                        .expect("a moved feed")
                        .instance_id;
                    let previous = switch
                        .previous
                        .iter()
                        .find(|owner| owner.instance_id == *instance_id)
                        .map(|owner| owner.candidate.name.clone());
                    let failure = provider_startup_feed_failure(
                        provider(switch.service),
                        startup.then_some(rejection.reason),
                        route.clone().or(previous),
                    );
                    match groups.iter_mut().find(|(entry, _)| *entry == failure) {
                        Some((_, feeds)) => feeds.push(*feed),
                        None => groups.push((failure, vec![*feed])),
                    }
                }
                for (failure, feeds) in groups {
                    self.fail_feeds(run, &feeds, failure);
                }
            }
        }
        self.after_switch(run);
    }

    fn release_started(&mut self, run: usize, switch: &RouteSwitchState) {
        let id = self.state.runs[run].run;
        for route in &switch.started {
            if self.state.runs[run]
                .owners
                .iter()
                .any(|owner| owner.candidate.configuration == *route)
            {
                continue;
            }
            self.state.runs[run].holds.retain(|entry| entry != route);
            self.release(route, RouteHolder::Run { run: id });
        }
    }

    fn after_switch(&mut self, run: usize) {
        self.process_pending(run);
        self.release_check(run);
        self.drop_unconfigured_selections();
    }

    /// When the active switch finishes, queued feeds start their own switch
    /// if they still need one.
    pub(super) fn process_pending(&mut self, run: usize) {
        while self.state.runs[run].switch.is_none()
            && !self.state.runs[run].paused
            && !self.state.runs[run].pending.is_empty()
        {
            let pending = self.state.runs[run].pending.remove(0);
            let Some(feed) = self.state.runs[run]
                .feeds
                .iter()
                .find(|entry| entry.feed == pending.feed)
                .cloned()
            else {
                continue;
            };
            match pending.change {
                Some(_) => {
                    // Classify again against the current settings.
                    let Some(owner) = self.state.runs[run]
                        .owners
                        .iter()
                        .position(|owner| owner.instance_id == feed.instance_id)
                    else {
                        continue;
                    };
                    match self.classify(run, owner) {
                        None => {}
                        Some(None) => self.provider_removed(run, &feed.instance_id),
                        Some(Some(kind)) => {
                            let owner = &self.state.runs[run].owners[owner];
                            let change = RouteChange {
                                change: kind,
                                route: owner.candidate.name.clone(),
                                choice: owner.candidate.choice.clone(),
                            };
                            self.begin_switch(run, feed.feed, Some(change));
                        }
                    }
                }
                None => {
                    if feed.failure.is_some() && feed.retryable {
                        self.begin_switch(run, feed.feed, None);
                    }
                }
            }
        }
    }

    pub(super) fn drop_switch_scope(&mut self, run: usize) {
        let Some(scope) = self.state.runs[run]
            .switch
            .as_mut()
            .and_then(|switch| switch.scope.take())
        else {
            return;
        };
        if let Some(index) = self.scope_index(scope) {
            self.state.scopes.remove(index);
            self.emit(RouteEffect::CancelAttempts { scope });
        }
    }

    fn stop_viewer_cleanup(&mut self, run: usize) {
        self.drop_switch_scope(run);
        self.state.runs[run].switch = None;
        let id = self.state.runs[run].run;
        self.emit(RouteEffect::StopViewer {
            run: id,
            reason: ViewerStop::CleanupUnconfirmed,
        });
    }
}
