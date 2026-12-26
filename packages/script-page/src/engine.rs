//! The page's thread: one QuickJS runtime, its timers and its requests.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use rquickjs::function::Opt;
use rquickjs::{
    ArrayBuffer, Context, Ctx, Function, Object, Persistent, Runtime, TypedArray, Value,
};
use sha2::{Digest, Sha256};

use crate::policy::Policy;
use crate::{
    Command, ScriptHeader, ScriptPageError, ScriptPageHost, ScriptPageSetup, ScriptRequest,
    ScriptResponse, bytes,
};

const PRELUDE: &str = include_str!("prelude.js");
/// Room for ABEMA's bundles and what they build; they took about 45 MB on a
/// desktop (#1980).
const MEMORY_LIMIT: usize = 256 << 20;
const STACK_LIMIT: usize = 4 << 20;
/// The most random bytes one call gives, as `getRandomValues` allows.
const RANDOM_LIMIT: usize = 65_536;

/// The functions of the prelude the thread calls.
struct Callbacks {
    step: Persistent<Function<'static>>,
    fire: Persistent<Function<'static>>,
    deliver: Persistent<Function<'static>>,
    fail: Persistent<Function<'static>>,
    event: Persistent<Function<'static>>,
}

#[derive(Default)]
struct State {
    /// Each timer's deadline, in order, with a count that keeps equal
    /// deadlines in the order they were set.
    timers: BTreeMap<(Instant, u64), u64>,
    deadlines: HashMap<u64, (Instant, u64)>,
    count: u64,
    /// Requests the host is making.
    requests: HashSet<u64>,
    /// Rejected promises without a handler yet, with their reasons.
    rejected: Vec<(Persistent<Value<'static>>, Persistent<Value<'static>>)>,
    callbacks: Option<Callbacks>,
}

impl State {
    fn arm(&mut self, id: u64, ms: f64) {
        self.disarm(id);
        let delay = if ms.is_finite() && ms > 0.0 {
            Duration::from_secs_f64(ms.min(86_400_000.0) / 1000.0)
        } else {
            Duration::ZERO
        };
        self.count += 1;
        let key = (Instant::now() + delay, self.count);
        self.timers.insert(key, id);
        self.deadlines.insert(id, key);
    }

    fn disarm(&mut self, id: u64) {
        if let Some(key) = self.deadlines.remove(&id) {
            self.timers.remove(&key);
        }
    }

    /// The next timer that is due.
    fn due(&mut self) -> Option<u64> {
        let (&key, &id) = self.timers.iter().next()?;
        if key.0 > Instant::now() {
            return None;
        }
        self.timers.remove(&key);
        self.deadlines.remove(&id);
        Some(id)
    }

    fn wait(&self) -> Duration {
        self.timers
            .keys()
            .next()
            .map_or(Duration::from_secs(3600), |(deadline, _)| {
                deadline.saturating_duration_since(Instant::now())
            })
    }
}

/// Starts the page's thread; false if it could not.
pub(crate) fn start(
    setup: ScriptPageSetup,
    host: Arc<dyn ScriptPageHost>,
    policy: Policy,
    receiver: Receiver<Command>,
    closed: Arc<AtomicBool>,
) -> bool {
    std::thread::Builder::new()
        .name("tachiai-script-page".into())
        .stack_size(16 << 20)
        .spawn(move || run(setup, host, policy, receiver, closed))
        .is_ok()
}

fn run(
    setup: ScriptPageSetup,
    host: Arc<dyn ScriptPageHost>,
    policy: Policy,
    receiver: Receiver<Command>,
    closed: Arc<AtomicBool>,
) {
    let Ok(runtime) = Runtime::new() else { return };
    runtime.set_memory_limit(MEMORY_LIMIT);
    runtime.set_max_stack_size(STACK_LIMIT);
    let interrupted = closed.clone();
    runtime.set_interrupt_handler(Some(Box::new(move || interrupted.load(Ordering::SeqCst))));
    let state = Rc::new(RefCell::new(State::default()));
    let tracked = state.clone();
    runtime.set_host_promise_rejection_tracker(Some(Box::new(
        move |ctx, promise, reason, handled| {
            let mut state = tracked.borrow_mut();
            if handled {
                state.rejected.retain(|(other, _)| {
                    other
                        .clone()
                        .restore(&ctx)
                        .map_or(true, |other| other != promise)
                });
            } else {
                state.rejected.push((
                    Persistent::save(&ctx, promise),
                    Persistent::save(&ctx, reason),
                ));
            }
        },
    )));
    let Ok(context) = Context::full(&runtime) else {
        return;
    };
    let started = Instant::now();

    let ready = context.with(|ctx| -> rquickjs::Result<()> {
        install(&ctx, &setup, &host, &policy, &state, &closed, started)?;
        ctx.eval::<(), _>(PRELUDE)?;
        if state.borrow().callbacks.is_none() {
            return Err(rquickjs::Error::Unknown);
        }
        for script in setup.scripts.iter().chain(std::iter::once(&setup.start)) {
            if ctx.eval::<(), _>(script.as_str()).is_err() {
                let exception = ctx.catch();
                dispatch(&ctx, &state, "error", exception);
            }
        }
        Ok(())
    });
    if ready.is_err() {
        return;
    }
    settle(&context, &state);

    while !closed.load(Ordering::SeqCst) {
        let wait = state.borrow().wait();
        match receiver.recv_timeout(wait) {
            Ok(Command::Step {
                name,
                function,
                arguments,
                reply,
            }) => {
                let answer = context.with(|ctx| step(&ctx, &state, name, function, arguments));
                settle(&context, &state);
                reply.send(if closed.load(Ordering::SeqCst) {
                    Err(ScriptPageError::Ended)
                } else {
                    Ok(answer)
                });
            }
            Ok(Command::Received { id, response }) => {
                if state.borrow_mut().requests.remove(&id) {
                    context.with(|ctx| receive(&ctx, &state, id, response));
                    settle(&context, &state);
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        loop {
            let due = state.borrow_mut().due();
            let Some(id) = due else { break };
            context.with(|ctx| {
                let fire = state.borrow().callbacks.as_ref().map(|c| c.fire.clone());
                if let Some(Ok(fire)) = fire.map(|f| f.restore(&ctx))
                    && fire.call::<_, ()>((id as f64,)).is_err()
                {
                    let exception = ctx.catch();
                    dispatch(&ctx, &state, "error", exception);
                }
            });
            settle(&context, &state);
            if closed.load(Ordering::SeqCst) {
                break;
            }
        }
    }
    let requests: Vec<u64> = state.borrow_mut().requests.drain().collect();
    for id in requests {
        host.cancel(id);
    }
    // The page's values go with its runtime, after the state that holds some.
    state.borrow_mut().callbacks = None;
    state.borrow_mut().rejected.clear();
}

/// Runs what promises queued, and reports the rejections no handler took,
/// as a browser does after each task.
fn settle(context: &Context, state: &Rc<RefCell<State>>) {
    for _ in 0..64 {
        context.with(|ctx| {
            while let Err(error) = ctx.drain_jobs() {
                if let Ok(exception) = error.into_value(&ctx) {
                    dispatch(&ctx, state, "error", exception);
                }
            }
        });
        let rejected = std::mem::take(&mut state.borrow_mut().rejected);
        if rejected.is_empty() {
            return;
        }
        context.with(|ctx| {
            for (_, reason) in rejected {
                if let Ok(reason) = reason.restore(&ctx) {
                    dispatch(&ctx, state, "unhandledrejection", reason);
                }
            }
        });
    }
}

fn dispatch<'js>(ctx: &Ctx<'js>, state: &Rc<RefCell<State>>, kind: &str, reason: Value<'js>) {
    let event = state.borrow().callbacks.as_ref().map(|c| c.event.clone());
    if let Some(Ok(event)) = event.map(|e| e.restore(ctx))
        && event.call::<_, ()>((kind, reason)).is_err()
    {
        let _ = ctx.catch();
    }
}

fn step(
    ctx: &Ctx<'_>,
    state: &Rc<RefCell<State>>,
    name: String,
    function: String,
    arguments: String,
) -> Option<String> {
    let step = state.borrow().callbacks.as_ref().map(|c| c.step.clone())?;
    match step
        .restore(ctx)
        .ok()?
        .call::<_, Option<String>>((name, function, arguments))
    {
        Ok(answer) => answer,
        Err(_) => {
            let _ = ctx.catch();
            None
        }
    }
}

fn receive(ctx: &Ctx<'_>, state: &Rc<RefCell<State>>, id: u64, response: Option<ScriptResponse>) {
    let callbacks = state
        .borrow()
        .callbacks
        .as_ref()
        .map(|c| (c.deliver.clone(), c.fail.clone()));
    let Some((deliver, fail)) = callbacks else {
        return;
    };
    let called = match response {
        Some(response) => {
            let headers: Vec<[String; 2]> = response
                .headers
                .into_iter()
                .map(|h| [h.name, h.value])
                .collect();
            let headers = serde_json::to_string(&headers).unwrap_or_else(|_| "[]".into());
            match (
                deliver.restore(ctx),
                ArrayBuffer::new(ctx.clone(), response.body),
            ) {
                (Ok(deliver), Ok(body)) => deliver.call::<_, ()>((
                    id as f64,
                    response.status,
                    response.url,
                    response.redirected,
                    headers,
                    body,
                )),
                (Err(error), _) | (_, Err(error)) => Err(error),
            }
        }
        None => fail
            .restore(ctx)
            .and_then(|fail| fail.call::<_, ()>((id as f64,))),
    };
    if called.is_err() {
        let exception = ctx.catch();
        dispatch(ctx, state, "error", exception);
    }
}

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(block.map(|b| b ^ 0x36));
    inner.update(data);
    let mut outer = Sha256::new();
    outer.update(block.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().to_vec()
}

/// The host's functions, on `__tachiaiHost`, which the prelude takes and
/// removes.
fn install<'js>(
    ctx: &Ctx<'js>,
    setup: &ScriptPageSetup,
    host: &Arc<dyn ScriptPageHost>,
    policy: &Policy,
    state: &Rc<RefCell<State>>,
    closed: &Arc<AtomicBool>,
    started: Instant,
) -> rquickjs::Result<()> {
    let object = Object::new(ctx.clone())?;
    object.set("address", setup.address.as_str())?;
    object.set("userAgent", setup.user_agent.as_str())?;
    object.set("language", setup.language.as_str())?;
    object.set("platform", setup.platform.as_str())?;
    object.set("timeZone", setup.time_zone.as_str())?;

    let (asked, requests, ended) = (host.clone(), state.clone(), closed.clone());
    let policy = policy.clone();
    object.set(
        "send",
        Function::new(
            ctx.clone(),
            move |id: f64,
                  method: String,
                  url: String,
                  headers: String,
                  body: Opt<Value<'js>>,
                  redirect: String|
                  -> bool {
                if ended.load(Ordering::SeqCst)
                    || !policy.allows(&url)
                    || !(id >= 1.0 && id.fract() == 0.0)
                {
                    return false;
                }
                let Ok(headers) = serde_json::from_str::<Vec<[String; 2]>>(&headers) else {
                    return false;
                };
                let body = match body.0 {
                    Some(value) if !value.is_null() && !value.is_undefined() => {
                        match TypedArray::<u8>::from_value(value)
                            .ok()
                            .as_ref()
                            .and_then(bytes::copy)
                        {
                            Some(bytes) => Some(bytes),
                            None => return false,
                        }
                    }
                    _ => None,
                };
                let id = id as u64;
                requests.borrow_mut().requests.insert(id);
                asked.send(
                    id,
                    ScriptRequest {
                        method,
                        url,
                        headers: headers
                            .into_iter()
                            .map(|[name, value]| ScriptHeader { name, value })
                            .collect(),
                        body,
                        follow_redirects: redirect == "follow",
                    },
                );
                true
            },
        )?,
    )?;
    let (stopped, requests) = (host.clone(), state.clone());
    object.set(
        "cancel",
        Function::new(ctx.clone(), move |id: f64| {
            let id = id as u64;
            if requests.borrow_mut().requests.remove(&id) {
                stopped.cancel(id);
            }
        })?,
    )?;
    let timers = state.clone();
    object.set(
        "timer",
        Function::new(ctx.clone(), move |id: f64, ms: f64| {
            timers.borrow_mut().arm(id as u64, ms)
        })?,
    )?;
    let timers = state.clone();
    object.set(
        "clear",
        Function::new(ctx.clone(), move |id: f64| {
            timers.borrow_mut().disarm(id as u64)
        })?,
    )?;
    object.set(
        "now",
        Function::new(ctx.clone(), move || {
            started.elapsed().as_secs_f64() * 1000.0
        })?,
    )?;
    object.set(
        "random",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, length: f64| -> rquickjs::Result<ArrayBuffer<'js>> {
                let mut bytes = vec![0u8; (length.max(0.0) as usize).min(RANDOM_LIMIT)];
                getrandom::fill(&mut bytes).map_err(|_| rquickjs::Error::Unknown)?;
                ArrayBuffer::new(ctx, bytes)
            },
        )?,
    )?;
    object.set(
        "sha256",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>, data: TypedArray<'js, u8>| -> rquickjs::Result<ArrayBuffer<'js>> {
                let data = bytes::copy(&data).ok_or(rquickjs::Error::Unknown)?;
                ArrayBuffer::new(ctx, Sha256::digest(&data).to_vec())
            },
        )?,
    )?;
    object.set(
        "hmac",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>,
             key: TypedArray<'js, u8>,
             data: TypedArray<'js, u8>|
             -> rquickjs::Result<ArrayBuffer<'js>> {
                let key = bytes::copy(&key).ok_or(rquickjs::Error::Unknown)?;
                let data = bytes::copy(&data).ok_or(rquickjs::Error::Unknown)?;
                ArrayBuffer::new(ctx, hmac(&key, &data))
            },
        )?,
    )?;
    object.set(
        "encode",
        Function::new(ctx.clone(), |ctx: Ctx<'js>, text: String| {
            ArrayBuffer::new(ctx, text.into_bytes())
        })?,
    )?;
    object.set(
        "decode",
        Function::new(
            ctx.clone(),
            |data: TypedArray<'js, u8>, fatal: bool| -> Option<String> {
                let data = bytes::copy(&data)?;
                if fatal {
                    String::from_utf8(data).ok()
                } else {
                    Some(String::from_utf8_lossy(&data).into_owned())
                }
            },
        )?,
    )?;
    let registered = state.clone();
    object.set(
        "register",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, callbacks: Object<'js>| -> rquickjs::Result<()> {
                let get = |name: &str| -> rquickjs::Result<Persistent<Function<'static>>> {
                    Ok(Persistent::save(&ctx, callbacks.get::<_, Function>(name)?))
                };
                let callbacks = Callbacks {
                    step: get("step")?,
                    fire: get("fire")?,
                    deliver: get("deliver")?,
                    fail: get("fail")?,
                    event: get("event")?,
                };
                registered.borrow_mut().callbacks = Some(callbacks);
                Ok(())
            },
        )?,
    )?;
    ctx.globals().set("__tachiaiHost", object)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::hmac;

    #[test]
    fn hmac_matches_rfc_4231() {
        // Test case 2 of RFC 4231.
        let mac = hmac(b"Jefe", b"what do ya want for nothing?");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }
}
