//! Read-only queries (`route_for`) and the settings rules they share with
//! the engine.

use crate::export;

use super::super::pool::{RouteService, RouteSettings, resolve};
use super::super::presentation::{RouteChangeNotice, route_pane_notice, route_status_line};
use super::*;

/// Every instance of the service with at least one route has the same first
/// route (UX-014's agreement).
pub(super) fn agreement(settings: Option<&RouteSettings>, service: RouteService) -> bool {
    let Some(settings) = settings else {
        return true;
    };
    let mut firsts = settings
        .instances
        .iter()
        .filter(|instance| instance.service == service)
        .filter_map(|instance| instance.routes.first())
        .map(|route| {
            (
                route.choice.clone(),
                super::super::pool::configuration(route),
            )
        });
    let Some(first) = firsts.next() else {
        return true;
    };
    firsts.all(|other| other == first)
}

/// The configurations every instance of the service with at least one route
/// configures, in the first such instance's order.
pub(super) fn shared_configurations(
    settings: Option<&RouteSettings>,
    service: RouteService,
) -> Vec<String> {
    let Some(settings) = settings else {
        return Vec::new();
    };
    let lists: Vec<Vec<String>> = settings
        .instances
        .iter()
        .filter(|instance| instance.service == service && !instance.routes.is_empty())
        .map(|instance| {
            instance
                .routes
                .iter()
                .map(super::super::pool::configuration)
                .collect()
        })
        .collect();
    let Some(first) = lists.first() else {
        return Vec::new();
    };
    let mut shared = Vec::new();
    for configuration in first {
        if lists.iter().all(|list| list.contains(configuration)) && !shared.contains(configuration)
        {
            shared.push(configuration.clone());
        }
    }
    shared
}

pub(super) fn selection_held(state: &RouteEngineState, service: RouteService) -> bool {
    let Some(selection) = state
        .selections
        .iter()
        .find(|selection| selection.service == service)
    else {
        return false;
    };
    state.runs.iter().filter(|run| !run.released).any(|run| {
        run.owners.iter().any(|owner| {
            owner.pool.service == service
                && owner.candidate.configuration == selection.candidate.configuration
        })
    })
}

/// The pane's change notice for a switch: the edited route while it is still
/// the one tried, or the removed route.
pub(super) fn change_notice(
    change: Option<&RouteChange>,
    edited_failed: bool,
) -> Option<RouteChangeNotice> {
    match change {
        Some(RouteChange {
            change: RouteChangeKind::Edited,
            route,
            ..
        }) if !edited_failed => Some(RouteChangeNotice::Edited {
            route: route.clone(),
        }),
        Some(RouteChange {
            change: RouteChangeKind::Removed,
            route,
            ..
        }) => Some(RouteChangeNotice::Removed {
            route: route.clone(),
        }),
        _ => None,
    }
}

/// The route a switch's notices name as failed: its failed route, or the
/// edited route once that failed too.
pub(super) fn switch_from(switch: &RouteSwitchState) -> Option<FailureRoute> {
    match &switch.change {
        Some(RouteChange {
            change: RouteChangeKind::Edited,
            route,
            ..
        }) if switch.edited_failed => Some(route.clone()),
        _ => switch.from.clone(),
    }
}

fn feed_answer(run: &RouteRunState, feed: i64) -> RouteAnswer {
    let Some(entry) = run.feeds.iter().find(|entry| entry.feed == feed) else {
        return RouteAnswer::Unknown;
    };
    // A released run holds no route, so its feeds name none, as Android's
    // viewer, which stops the run once no feed can recover (D8).
    if run.released {
        return RouteAnswer::Feed {
            status: None,
            pane: None,
        };
    }
    let owner = run
        .owners
        .iter()
        .find(|owner| owner.instance_id == entry.instance_id);
    let switch = run
        .switch
        .as_ref()
        .filter(|switch| switch.feeds.contains(&feed));
    let pending = run.pending.iter().find(|pending| pending.feed == feed);
    let exhausted = entry.exhausted.is_some()
        && entry
            .failure
            .as_ref()
            .is_some_and(|failure| failure.reason == FeedFailureReason::RoutesExhausted);
    let visible_try = entry
        .route_try
        .as_ref()
        .filter(|_| entry.failure.is_none() || entry.retrying);
    let trying = switch
        .and_then(|switch| switch.trying.clone())
        .or_else(|| visible_try.map(|attempt| attempt.to.clone()));
    let status = route_status_line(
        owner.map(|owner| owner.candidate.name.clone()),
        switch.is_some() || pending.is_some(),
        exhausted,
        trying,
    );
    let pane = if let Some(switch) = switch {
        Some(route_pane_notice(
            switch_from(switch),
            switch.trying.clone(),
            change_notice(switch.change.as_ref(), switch.edited_failed),
        ))
    } else if let Some(pending) = pending {
        // A queued change shows its own notice; a queued failure names the
        // route that is not responding.
        let change = change_notice(pending.change.as_ref(), false);
        let from = match change {
            Some(_) => None,
            None => owner.map(|owner| owner.candidate.name.clone()),
        };
        Some(route_pane_notice(from, None, change))
    } else {
        visible_try.map(|attempt| {
            route_pane_notice(
                attempt.from.clone(),
                Some(attempt.to.clone()),
                attempt.change.clone(),
            )
        })
    };
    RouteAnswer::Feed { status, pane }
}

/// Whether a run's feed is moving to another route: in the run's active
/// switch or queued for one (#1381, Android's `ViewerRouteRun.moving`).
#[export]
pub fn route_feed_moving(run: RouteRunState, feed: i64) -> bool {
    run.switch
        .as_ref()
        .is_some_and(|switch| switch.feeds.contains(&feed))
        || run.pending.iter().any(|pending| pending.feed == feed)
}

/// Answer a read-only query from an engine state: a scope's selected
/// candidate, a `PerService` service's one route, a binding's pinned
/// candidate, or a feed's status line and pane.
#[export]
pub fn route_for(state: RouteEngineState, query: RouteQuery) -> RouteAnswer {
    match query {
        RouteQuery::Instance { scope } => {
            let Some(scope) = state.scopes.iter().find(|entry| entry.scope == scope) else {
                return RouteAnswer::Unknown;
            };
            if scope.stopped.is_some() {
                RouteAnswer::Refuse {
                    reason: RouteDenial::Stopped,
                }
            } else if let Some(selected) = scope.selected {
                RouteAnswer::Use {
                    candidate: scope.pool.candidates[selected as usize].clone(),
                }
            } else if scope.walk.is_some() {
                RouteAnswer::Wait {
                    reason: RouteWaitReason::Trying,
                }
            } else {
                RouteAnswer::Wait {
                    reason: RouteWaitReason::NotSelected,
                }
            }
        }
        RouteQuery::Service { service } => {
            if state.capabilities.of(service).granularity != Granularity::PerService {
                return RouteAnswer::Unknown;
            }
            let held = selection_held(&state, service);
            if !held && !agreement(state.settings.as_ref(), service) {
                return RouteAnswer::Refuse {
                    reason: RouteDenial::Conflict,
                };
            }
            match state
                .selections
                .iter()
                .find(|selection| selection.service == service)
            {
                Some(selection) => RouteAnswer::Use {
                    candidate: selection.candidate.clone(),
                },
                None => RouteAnswer::Wait {
                    reason: RouteWaitReason::NotSelected,
                },
            }
        }
        RouteQuery::Binding { binding } => {
            let Some(entry) = state.bindings.iter().find(|entry| entry.binding == binding) else {
                return RouteAnswer::Unknown;
            };
            if let Some(refusal) = entry.refusal {
                return RouteAnswer::Refuse {
                    reason: match refusal {
                        RouteRefusal::PoolChanged => RouteDenial::PoolChanged,
                        RouteRefusal::ReadFailed => RouteDenial::ReadFailed,
                        RouteRefusal::OwnerChanged => RouteDenial::OwnerChanged,
                        RouteRefusal::InvalidProof => RouteDenial::InvalidProof,
                    },
                };
            }
            let candidate = state
                .settings
                .as_ref()
                .and_then(|settings| settings.pool(&entry.instance_id, entry.service))
                .and_then(|pool| {
                    resolve(&pool, entry.pinned.as_deref())
                        .ok()
                        .map(|index| pool.candidates[index].clone())
                });
            match candidate {
                Some(candidate) if entry.passed => RouteAnswer::Use { candidate },
                _ => RouteAnswer::Wait {
                    reason: RouteWaitReason::Unchecked,
                },
            }
        }
        RouteQuery::Feed { run, feed } => state
            .runs
            .iter()
            .find(|entry| entry.run == run)
            .map_or(RouteAnswer::Unknown, |run| feed_answer(run, feed)),
    }
}
