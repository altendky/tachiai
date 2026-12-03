//! Playback runs: the plan and shared-route check at start (R5), holds and
//! their release (R6), feed failures that start a switch (R7), configuration
//! changes during playback (R12) and `PerService` selections.

use crate::feed::{FeedFailure, FeedProvider, feed_recovery_action, provider_startup_feed_failure};

use super::super::pool::{RouteCandidate, RouteChoice, RouteService, resolve, route_pool};
use super::super::recovery::route_switch_wanted;
use super::core::Context;
use super::query::{agreement, selection_held, shared_configurations};
use super::*;

pub(super) fn provider(service: RouteService) -> FeedProvider {
    match service {
        RouteService::Abema => FeedProvider::Abema,
        RouteService::Twitch => FeedProvider::Twitch,
    }
}

const SERVICES: [RouteService; 2] = [RouteService::Abema, RouteService::Twitch];

impl Context<'_> {
    pub(super) fn run_index(&self, run: i64) -> Option<usize> {
        self.state.runs.iter().position(|entry| entry.run == run)
    }

    pub(super) fn feed_index(&self, run: usize, feed: i64) -> Option<usize> {
        self.state.runs[run]
            .feeds
            .iter()
            .position(|entry| entry.feed == feed)
    }

    pub(super) fn selection_held(&self, service: RouteService) -> bool {
        selection_held(self.state, service)
    }

    pub(super) fn service_agreement(&self, service: RouteService) -> bool {
        agreement(self.settings(), service)
    }

    pub(super) fn shared_configurations(&self, service: RouteService) -> Vec<String> {
        shared_configurations(self.settings(), service)
    }

    /// `PerService`: the service's one route follows the latest selection; the
    /// selection holds its route's transport.
    pub(super) fn select_service(&mut self, service: RouteService, candidate: &RouteCandidate) {
        let previous = self
            .state
            .selections
            .iter()
            .position(|selection| selection.service == service);
        if let Some(index) = previous {
            let selection = &mut self.state.selections[index];
            if selection.candidate.configuration == candidate.configuration {
                selection.candidate = candidate.clone();
                return;
            }
        }
        let old = previous.map(|index| self.state.selections.remove(index));
        self.state.selections.push(RouteServiceSelection {
            service,
            candidate: candidate.clone(),
        });
        self.hold(&candidate.configuration, RouteHolder::Selection { service });
        if let Some(old) = old {
            self.release(
                &old.candidate.configuration,
                RouteHolder::Selection { service },
            );
        }
    }

    pub(super) fn start_playback(
        &mut self,
        run: i64,
        feeds: Vec<RouteFeedSlot>,
        scopes: Vec<RunScope>,
        _read: &OwnerRead,
    ) {
        if run < 0 || self.run_index(run).is_some() {
            return;
        }
        let mut instances: Vec<(String, RouteService)> = Vec::new();
        for feed in &feeds {
            if !instances.iter().any(|(id, _)| *id == feed.instance_id) {
                instances.push((feed.instance_id.clone(), feed.service));
            }
        }
        let mut owners: Vec<RouteOwner> = Vec::new();
        let mut failed: Vec<(String, FeedFailure)> = Vec::new();
        let mut stopped_after_start = false;
        for (instance_id, service) in &instances {
            let scope = scopes
                .iter()
                .find(|scope| scope.instance_id == *instance_id)
                .and_then(|scope| self.scope_index(scope.scope));
            let Some(index) = scope else {
                failed.push((
                    instance_id.clone(),
                    provider_startup_feed_failure(provider(*service), None, None),
                ));
                continue;
            };
            let scope = &self.state.scopes[index];
            match scope.selected {
                Some(selected) => {
                    if scope.stopped.is_some() {
                        stopped_after_start = true;
                    }
                    // Revalidate the captured candidate against this read.
                    let candidate = scope.pool.candidates[selected as usize].clone();
                    let current = self
                        .settings()
                        .and_then(|settings| settings.pool(instance_id, *service))
                        .filter(|pool| {
                            pool.proof == scope.pool.proof
                                && resolve(pool, Some(&candidate.proof)).is_ok()
                        });
                    match current {
                        Some(pool) => owners.push(RouteOwner {
                            instance_id: instance_id.clone(),
                            pool,
                            candidate,
                        }),
                        None => failed.push((
                            instance_id.clone(),
                            provider_startup_feed_failure(
                                provider(*service),
                                None,
                                Some(candidate.name),
                            ),
                        )),
                    }
                }
                None => {
                    let rejection = scope.stopped.map(|stopped| stopped.reason);
                    failed.push((
                        instance_id.clone(),
                        provider_startup_feed_failure(
                            provider(*service),
                            rejection,
                            self.attempted_route(index),
                        ),
                    ));
                }
            }
        }
        if stopped_after_start {
            self.emit(RouteEffect::StopViewer {
                run,
                reason: ViewerStop::ProviderConnectionStopped,
            });
            return;
        }
        // R5: one shared route per service whose transport is process-wide.
        for service in SERVICES {
            if !self.routing(service).shared_effective_route {
                continue;
            }
            let ids: Vec<&String> = instances
                .iter()
                .filter(|(_, entry)| *entry == service)
                .map(|(id, _)| id)
                .collect();
            if ids.len() <= 1 {
                continue;
            }
            let configurations: Vec<Option<&String>> = ids
                .iter()
                .map(|id| {
                    owners
                        .iter()
                        .find(|owner| owner.instance_id == **id)
                        .map(|owner| &owner.candidate.configuration)
                })
                .collect();
            if configurations.iter().any(Option::is_none)
                || configurations
                    .iter()
                    .any(|entry| *entry != configurations[0])
            {
                self.emit(RouteEffect::RetireScopes {
                    run,
                    instance_ids: instances.iter().map(|(id, _)| id.clone()).collect(),
                });
                self.emit(RouteEffect::StopViewer {
                    run,
                    reason: ViewerStop::RoutesIncompatible,
                });
                return;
            }
        }
        let mut holds: Vec<String> = Vec::new();
        for owner in &owners {
            if !holds.contains(&owner.candidate.configuration) {
                holds.push(owner.candidate.configuration.clone());
            }
        }
        for route in &holds {
            self.hold(route, RouteHolder::Run { run });
        }
        let feeds: Vec<RouteRunFeed> = feeds
            .into_iter()
            .map(|feed| RouteRunFeed {
                feed: feed.feed,
                instance_id: feed.instance_id,
                service: feed.service,
                failure: None,
                waiting: false,
                automatic_pending: false,
                retryable: true,
                retrying: false,
                route_try: None,
                exhausted: None,
            })
            .collect();
        self.state.runs.push(RouteRunState {
            run,
            feeds,
            owners,
            holds,
            paused: false,
            released: false,
            passes: Default::default(),
            switch: None,
            pending: Vec::new(),
            records: Vec::new(),
            applying: Vec::new(),
        });
        let index = self.state.runs.len() - 1;
        for (instance_id, failure) in failed {
            let feeds: Vec<i64> = self.state.runs[index]
                .feeds
                .iter()
                .filter(|feed| feed.instance_id == instance_id)
                .map(|feed| feed.feed)
                .collect();
            self.fail_feeds(index, &feeds, failure);
        }
        for service in SERVICES {
            if !self.routing(service).shared_effective_route {
                continue;
            }
            let run_state = &self.state.runs[index];
            let route = run_state
                .feeds
                .iter()
                .filter(|feed| feed.service == service)
                .find_map(|feed| {
                    run_state
                        .owners
                        .iter()
                        .find(|owner| owner.instance_id == feed.instance_id)
                })
                .map(|owner| owner.candidate.configuration.clone());
            if let Some(route) = route {
                let deadline_ms = self.now.saturating_add(super::super::SHARED_ROUTE_APPLY_MS);
                self.state.runs[index].applying.push(RouteSharedApply {
                    service,
                    route: route.clone(),
                    deadline_ms,
                });
                self.emit(RouteEffect::ApplySharedRoute {
                    run,
                    switch: None,
                    route,
                    deadline_ms,
                });
            }
        }
        self.release_check(index);
    }

    /// Fail feeds with one failure, recording it.
    pub(super) fn fail_feeds(&mut self, run: usize, feeds: &[i64], failure: FeedFailure) {
        if feeds.is_empty() {
            return;
        }
        for feed in feeds {
            if let Some(index) = self.feed_index(run, *feed) {
                let entry = &mut self.state.runs[run].feeds[index];
                entry.failure = Some(failure.clone());
                entry.route_try = None;
                entry.retrying = false;
                entry.automatic_pending = false;
            }
        }
        let id = self.state.runs[run].run;
        self.emit(RouteEffect::FailFeeds {
            run: id,
            feeds: feeds.to_vec(),
            failure,
        });
    }

    pub(super) fn shared_route_applied(&mut self, run: i64, switch: Option<i64>, ok: bool) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        match switch {
            Some(switch) => self.switch_shared_applied(index, switch, ok),
            None => {
                if self.state.runs[index].applying.is_empty() {
                    return;
                }
                let apply = self.state.runs[index].applying.remove(0);
                if !ok {
                    self.shared_apply_failed(index, apply.service);
                }
            }
        }
    }

    fn shared_apply_failed(&mut self, run: usize, service: RouteService) {
        let state = &self.state.runs[run];
        let mut groups: Vec<(FeedFailure, Vec<i64>)> = Vec::new();
        for feed in state
            .feeds
            .iter()
            .filter(|feed| feed.service == service && feed.failure.is_none())
        {
            let route = state
                .owners
                .iter()
                .find(|owner| owner.instance_id == feed.instance_id)
                .map(|owner| owner.candidate.name.clone());
            let failure = provider_startup_feed_failure(provider(service), None, route);
            match groups.iter_mut().find(|(entry, _)| *entry == failure) {
                Some((_, feeds)) => feeds.push(feed.feed),
                None => groups.push((failure, vec![feed.feed])),
            }
        }
        for (failure, feeds) in groups {
            self.fail_feeds(run, &feeds, failure);
        }
        self.release_check(run);
    }

    pub(super) fn tick_runs(&mut self) {
        for index in 0..self.state.runs.len() {
            let expired: Vec<RouteService> = self.state.runs[index]
                .applying
                .iter()
                .filter(|apply| self.now >= apply.deadline_ms)
                .map(|apply| apply.service)
                .collect();
            self.state.runs[index]
                .applying
                .retain(|apply| self.now < apply.deadline_ms);
            for service in expired {
                self.shared_apply_failed(index, service);
            }
            self.switch_tick(index);
        }
    }

    pub(super) fn pause(&mut self, run: i64, paused: bool) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        self.state.runs[index].paused = paused;
        if !paused {
            self.process_pending(index);
        }
    }

    pub(super) fn feed_ready(&mut self, run: i64, feed: i64) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        let Some(position) = self.feed_index(index, feed) else {
            return;
        };
        let entry = &mut self.state.runs[index].feeds[position];
        entry.failure = None;
        entry.retrying = false;
        entry.waiting = false;
        entry.automatic_pending = false;
        entry.exhausted = None;
        if let Some(attempt) = entry.route_try.take() {
            self.emit(RouteEffect::Notice {
                run,
                notice: RouteNotice::NowUsing { route: attempt.to },
            });
        }
    }

    pub(super) fn feed_failed(&mut self, run: i64, feed: i64, input: RouteFeedFailureInput) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        let Some(position) = self.feed_index(index, feed) else {
            return;
        };
        let state = &mut self.state.runs[index];
        let entry = &mut state.feeds[position];
        entry.failure = Some(input.failure.clone());
        entry.route_try = None;
        entry.retrying = false;
        entry.waiting = input.waiting;
        entry.automatic_pending = input.decision == FeedAutoRecoveryDecision::Scheduled;
        entry.retryable = input.retryable;
        let instance_id = entry.instance_id.clone();
        let moving = state
            .switch
            .as_ref()
            .is_some_and(|switch| switch.feeds.contains(&feed))
            || state.pending.iter().any(|pending| pending.feed == feed);
        if !moving && !state.paused && !input.waiting && input.retryable {
            let configured = state
                .owners
                .iter()
                .find(|owner| owner.instance_id == instance_id)
                .map_or(0, |owner| owner.pool.candidates.len() as i32);
            if route_switch_wanted(input.decision, input.failure, input.transport, configured) {
                self.begin_switch(index, feed, None);
            }
        }
        self.release_check(index);
    }

    pub(super) fn feed_healthy(&mut self, run: i64, feed: i64, sustained: bool) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        let Some(position) = self.feed_index(index, feed) else {
            return;
        };
        if sustained {
            let service = self.state.runs[index].feeds[position].service;
            self.state.runs[index].passes.end(service.name());
        }
    }

    pub(super) fn user_retry(&mut self, run: i64, feed: i64) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        let Some(position) = self.feed_index(index, feed) else {
            return;
        };
        let state = &self.state.runs[index];
        let entry = &state.feeds[position];
        let Some(record) = entry.exhausted.filter(|_| {
            entry
                .failure
                .as_ref()
                .is_some_and(|failure| failure.reason == FeedFailureReason::RoutesExhausted)
        }) else {
            return;
        };
        if state.switch.is_some() || !entry.retryable {
            return;
        }
        let Some(record) = state
            .records
            .iter()
            .find(|entry| entry.record == record)
            .cloned()
        else {
            return;
        };
        let feeds: Vec<i64> = record
            .feeds
            .iter()
            .copied()
            .filter(|feed| {
                state.feeds.iter().any(|entry| {
                    entry.feed == *feed
                        && entry.exhausted == Some(record.record)
                        && entry.failure.as_ref().is_some_and(|failure| {
                            failure.reason == FeedFailureReason::RoutesExhausted
                        })
                })
            })
            .collect();
        self.state.runs[index].passes.end(record.service.name());
        self.start_switch(
            index,
            RouteSwitchState {
                switch: 0,
                service: record.service,
                feeds,
                instances: record.instances,
                previous: record.previous,
                from: None,
                from_ordinal: None,
                skip: Vec::new(),
                reason: RouteSwitchReason::Retry,
                manual: true,
                change: None,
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

    pub(super) fn stream_removed(&mut self, run: i64, feed: i64) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        if self.feed_index(index, feed).is_none() {
            return;
        }
        self.remove_moving(index, &[feed]);
        self.fail_feeds(
            index,
            &[feed],
            FeedFailure::new(FeedFailureReason::StreamRemoved),
        );
        self.release_check(index);
    }

    /// Take feeds out of the pending queue and the active switch.
    fn remove_moving(&mut self, run: usize, feeds: &[i64]) {
        let state = &mut self.state.runs[run];
        state
            .pending
            .retain(|pending| !feeds.contains(&pending.feed));
        if let Some(switch) = state.switch.as_mut() {
            switch.feeds.retain(|feed| !feeds.contains(feed));
        }
    }

    pub(super) fn stop_playback(&mut self, run: i64) {
        let Some(index) = self.run_index(run) else {
            return;
        };
        self.drop_switch_scope(index);
        let state = self.state.runs.remove(index);
        for route in state.holds {
            self.release(&route, RouteHolder::Run { run });
        }
    }

    /// Release every hold once no feed can recover: every feed failed, none
    /// offers a recovery action, none is waiting, and no switch is active or
    /// pending (Android's whole-run release, D8).
    pub(super) fn release_check(&mut self, run: usize) {
        let state = &self.state.runs[run];
        if state.released
            || state.switch.is_some()
            || !state.pending.is_empty()
            || !state.feeds.iter().all(|feed| {
                !feed.waiting
                    && feed
                        .failure
                        .as_ref()
                        .is_some_and(|failure| feed_recovery_action(failure.clone()).is_none())
            })
        {
            return;
        }
        let id = state.run;
        let holds = std::mem::take(&mut self.state.runs[run].holds);
        self.state.runs[run].released = true;
        for route in holds {
            self.release(&route, RouteHolder::Run { run: id });
        }
    }

    /// Release the run's routes no owner or switch still uses.
    pub(super) fn release_unused(&mut self, run: usize) {
        let state = &self.state.runs[run];
        let id = state.run;
        let unused: Vec<String> = state
            .holds
            .iter()
            .filter(|route| {
                !state
                    .owners
                    .iter()
                    .any(|owner| owner.candidate.configuration == **route)
                    && !state
                        .switch
                        .as_ref()
                        .is_some_and(|switch| switch.started.contains(route))
            })
            .cloned()
            .collect();
        self.state.runs[run]
            .holds
            .retain(|route| !unused.contains(route));
        for route in unused {
            self.release(&route, RouteHolder::Run { run: id });
        }
    }

    pub(super) fn retire_recovery_work(&mut self) {
        for index in 0..self.state.runs.len() {
            self.state.runs[index].pending.clear();
            if self.state.runs[index].switch.is_some() {
                self.finish_switch_stopped(
                    index,
                    StartupRejection::of(ProviderStartupFailure::Cancelled),
                    None,
                    false,
                );
            }
        }
    }

    /// R12 and `PerService`: compare every playing route with the new
    /// settings.
    pub(super) fn settings_changed_everywhere(&mut self) {
        for index in 0..self.state.runs.len() {
            self.reconcile(index);
        }
        for service in SERVICES {
            let Some(position) = self
                .state
                .selections
                .iter()
                .position(|selection| selection.service == service)
            else {
                continue;
            };
            let configuration = self.state.selections[position]
                .candidate
                .configuration
                .clone();
            if !self.selection_held(service)
                && (!self.service_agreement(service)
                    || !self.shared_configurations(service).contains(&configuration))
            {
                self.state.selections.remove(position);
                self.release(&configuration, RouteHolder::Selection { service });
            }
        }
    }

    /// `PerService`: once no switch moves it, a selection whose route no
    /// setup of its service configures any more (a removed route's walk
    /// found nothing) is dropped, so its transport stops; a held selection
    /// waits for its switch.
    pub(super) fn drop_unconfigured_selections(&mut self) {
        for service in SERVICES {
            let Some(position) = self
                .state
                .selections
                .iter()
                .position(|selection| selection.service == service)
            else {
                continue;
            };
            let configuration = self.state.selections[position]
                .candidate
                .configuration
                .clone();
            let switching = self.state.runs.iter().any(|run| {
                run.switch
                    .as_ref()
                    .is_some_and(|switch| switch.service == service)
                    || run.pending.iter().any(|pending| {
                        run.feeds
                            .iter()
                            .any(|feed| feed.feed == pending.feed && feed.service == service)
                    })
            });
            if !switching && !self.shared_configurations(service).contains(&configuration) {
                self.state.selections.remove(position);
                self.release(&configuration, RouteHolder::Selection { service });
            }
        }
    }

    /// Classify an owner against the current settings: `None` keeps it
    /// (re-pinned), otherwise the change that invalidated it.
    pub(super) fn classify(&mut self, run: usize, owner: usize) -> Option<Option<RouteChangeKind>> {
        let entry = &self.state.runs[run].owners[owner];
        let service = entry.pool.service;
        let Some(instance) = self
            .settings()
            .and_then(|settings| settings.instance(&entry.instance_id))
            .filter(|instance| instance.service == service)
            .cloned()
        else {
            // The provider was removed.
            return Some(None);
        };
        let pool = route_pool(instance);
        let per_service = self.routing(service).granularity == Granularity::PerService;
        let shared = !per_service
            || self
                .shared_configurations(service)
                .contains(&entry.candidate.configuration);
        let same = pool.candidates.iter().find(|candidate| {
            candidate.choice == entry.candidate.choice
                && candidate.configuration == entry.candidate.configuration
        });
        if let (true, Some(candidate)) = (shared, same) {
            let candidate = candidate.clone();
            let entry = &mut self.state.runs[run].owners[owner];
            entry.pool = pool;
            entry.candidate = candidate;
            return None;
        }
        // An edit changes the playing route's configuration, so on
        // `PerService` the edited configuration, not the old one, must be one
        // every setup configures.
        let edited = |candidate: &RouteCandidate| {
            candidate.configuration != "MISSING"
                && (!per_service
                    || self
                        .shared_configurations(service)
                        .contains(&candidate.configuration))
        };
        let kind = match &entry.candidate.choice {
            RouteChoice::Saved { .. } if shared || per_service => pool
                .candidates
                .iter()
                .find(|candidate| candidate.choice == entry.candidate.choice)
                .filter(|candidate| edited(candidate))
                .map_or(RouteChangeKind::Removed, |_| RouteChangeKind::Edited),
            _ => RouteChangeKind::Removed,
        };
        Some(Some(kind))
    }

    fn reconcile(&mut self, run: usize) {
        if self.state.runs[run].released || self.settings().is_none() {
            return;
        }
        let mut owner = 0;
        while owner < self.state.runs[run].owners.len() {
            match self.classify(run, owner) {
                None => owner += 1,
                Some(None) => {
                    let instance_id = self.state.runs[run].owners[owner].instance_id.clone();
                    self.provider_removed(run, &instance_id);
                }
                Some(Some(kind)) => {
                    if !self.queue_change(run, owner, kind) {
                        owner += 1;
                    }
                }
            }
        }
        self.release_check(run);
    }

    /// R12: the provider was removed. Its feeds stop at once, without a
    /// recovery action.
    pub(super) fn provider_removed(&mut self, run: usize, instance_id: &str) {
        let state = &self.state.runs[run];
        let feeds: Vec<i64> = state
            .feeds
            .iter()
            .filter(|feed| {
                feed.instance_id == instance_id
                    && !feed.failure.as_ref().is_some_and(|failure| {
                        matches!(
                            failure.reason,
                            FeedFailureReason::ProviderRemoved | FeedFailureReason::StreamRemoved
                        )
                    })
            })
            .map(|feed| feed.feed)
            .collect();
        self.remove_moving(run, &feeds);
        let state = &mut self.state.runs[run];
        state
            .owners
            .retain(|owner| owner.instance_id != instance_id);
        if let Some(switch) = state.switch.as_mut() {
            switch.instances.retain(|id| id != instance_id);
        }
        self.fail_feeds(
            run,
            &feeds,
            FeedFailure::new(FeedFailureReason::ProviderRemoved),
        );
        self.release_unused(run);
    }

    /// R12: the playing route was edited or removed. Its group switches, now
    /// or once the viewer resumes and any active switch ends. Returns whether
    /// the owner was dropped.
    fn queue_change(&mut self, run: usize, owner: usize, kind: RouteChangeKind) -> bool {
        let state = &self.state.runs[run];
        let entry = &state.owners[owner];
        let change = RouteChange {
            change: kind,
            route: entry.candidate.name.clone(),
            choice: entry.candidate.choice.clone(),
        };
        let group = self.group_feeds(run, &entry.instance_id);
        let trigger = group.iter().copied().find(|feed| {
            let entry = state.feeds.iter().find(|entry| entry.feed == *feed);
            entry.is_some_and(|entry| {
                !entry.waiting && (entry.failure.is_none() || entry.automatic_pending)
            })
        });
        let Some(trigger) = trigger else {
            // Nothing plays on the route: drop it; a later Retry resolves
            // the current routes.
            let configuration = entry.candidate.configuration.clone();
            self.state.runs[run]
                .owners
                .retain(|owner| owner.candidate.configuration != configuration);
            self.release_unused(run);
            return true;
        };
        let state = &mut self.state.runs[run];
        if state.paused || state.switch.is_some() {
            if !state.pending.iter().any(|pending| pending.feed == trigger) {
                state.pending.push(RoutePendingSwitch {
                    feed: trigger,
                    change: Some(change),
                });
            }
            return false;
        }
        self.begin_switch(run, trigger, Some(change));
        false
    }

    /// The feeds that move with a feed of this instance: the same service on
    /// the same configuration, whichever instance (D3); every feed of a
    /// `PerService` service.
    pub(super) fn group_feeds(&self, run: usize, instance_id: &str) -> Vec<i64> {
        let state = &self.state.runs[run];
        let Some(owner) = state
            .owners
            .iter()
            .find(|owner| owner.instance_id == instance_id)
        else {
            return Vec::new();
        };
        let service = owner.pool.service;
        let per_service = self.routing(service).granularity == Granularity::PerService;
        state
            .feeds
            .iter()
            .filter(|feed| {
                feed.service == service
                    && (per_service
                        || state.owners.iter().any(|other| {
                            other.instance_id == feed.instance_id
                                && other.candidate.configuration == owner.candidate.configuration
                        }))
            })
            .map(|feed| feed.feed)
            .collect()
    }
}
