//! A page's scripts, requests, timers and events, with a host that answers
//! from memory.

use std::future::Future;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Wake, Waker};
use std::thread;
use std::time::{Duration, Instant};

use tachiai_script_page::{
    ScriptPage, ScriptPageError, ScriptPageHost, ScriptPageSetup, ScriptRequest, ScriptResponse,
};

struct Unpark(thread::Thread);

impl Wake for Unpark {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}

fn block_on<F: Future>(future: F) -> F::Output {
    let waker = Waker::from(Arc::new(Unpark(thread::current())));
    let mut context = Context::from_waker(&waker);
    let mut future = std::pin::pin!(future);
    loop {
        if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
        thread::park_timeout(Duration::from_millis(50));
    }
}

/// Answers every request with its method and body, after a moment.
#[derive(Default)]
struct Host {
    page: Mutex<Option<Arc<ScriptPage>>>,
    asked: Mutex<Vec<ScriptRequest>>,
    cancelled: Mutex<Vec<u64>>,
}

impl ScriptPageHost for Host {
    fn send(&self, id: u64, request: ScriptRequest) {
        self.asked.lock().unwrap().push(request.clone());
        let page = self.page.lock().unwrap().clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            let body = format!(
                "{} {}",
                request.method,
                String::from_utf8(request.body.unwrap_or_default()).unwrap()
            );
            let response = ScriptResponse {
                status: 200,
                url: request.url,
                redirected: false,
                headers: vec![tachiai_script_page::ScriptHeader {
                    name: "content-type".into(),
                    value: "text/plain".into(),
                }],
                body: body.into_bytes(),
            };
            if let Some(page) = page {
                page.received(id, Some(response));
            }
        });
    }

    fn cancel(&self, id: u64) {
        self.cancelled.lock().unwrap().push(id);
    }
}

const PAGE: &str = r#"
(() => {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = () => Promise.reject(new Error('POLICY'));
  const state = { answer: null, ticks: 0, errors: [], rejections: 0 };
  window.addEventListener('error', event => { event.preventDefault(); state.errors.push(String(event.message)); });
  window.addEventListener('unhandledrejection', event => { event.preventDefault(); state.rejections++; });
  window.__page = {
    ask(url, body) {
      state.answer = 'PENDING';
      nativeFetch(url, body === undefined ? {} : { method: 'POST', body, headers: { 'X-Test': 'yes' } })
        .then(async reply => {
          const reader = reply.body.getReader(), parts = [];
          for (;;) { const next = await reader.read(); if (next.done) break; parts.push(next.value); }
          state.answer = reply.status + ' ' + reply.headers.get('Content-Type') + ' ' +
            parts.map(part => new TextDecoder('utf-8', { fatal: true }).decode(part)).join('');
        }, () => { state.answer = 'REFUSED'; });
      return 'STARTED';
    },
    answer: () => state.answer,
    tick() { setTimeout(() => { state.ticks++; }, 30); const id = setTimeout(() => { state.ticks += 100; }, 10); clearTimeout(id); },
    ticks: () => state.ticks,
    throwLater() { setTimeout(() => { throw new Error('late'); }, 0); Promise.reject(new Error('unhandled')); },
    errors: () => ({ errors: state.errors, rejections: state.rejections }),
    globals: () => ({ host: typeof __tachiaiHost, document: typeof document, fetch: typeof fetch, origin: location.origin,
      language: navigator.language, uuid: /^[0-9a-f-]{36}$/.test(crypto.randomUUID()),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, console: typeof console.log }),
    args: (a, b, c) => [a, b, c],
  };
})();
"#;

fn page(policy: &str) -> (Arc<ScriptPage>, Arc<Host>) {
    let host = Arc::new(Host::default());
    let page = ScriptPage::new(
        ScriptPageSetup {
            address: "https://abema.tv/".into(),
            policy: policy.into(),
            scripts: vec![PAGE.into()],
            start: "window.__started = true;".into(),
            user_agent: "Test".into(),
            language: "en-US".into(),
            platform: "iPhone".into(),
            time_zone: "Asia/Tokyo".into(),
        },
        host.clone(),
    );
    *host.page.lock().unwrap() = Some(page.clone());
    (page, host)
}

fn call(page: &ScriptPage, function: &str, arguments: &str) -> Option<String> {
    block_on(page.call("__page".into(), function.into(), arguments.into())).unwrap()
}

fn until(page: &ScriptPage, function: &str, expected: &str) -> Option<String> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let answer = call(page, function, "[]");
        if answer.as_deref() == Some(expected) || Instant::now() > deadline {
            return answer;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn a_request_the_policy_allows_is_made_and_answered() {
    let (page, host) = page("default-src 'none'; connect-src https://api.example.com/v1/");
    assert_eq!(
        call(
            &page,
            "ask",
            r#"["https://api.example.com/v1/users/1", "hello"]"#
        )
        .as_deref(),
        Some("STARTED")
    );
    assert_eq!(
        until(&page, "answer", "200 text/plain POST hello").as_deref(),
        Some("200 text/plain POST hello")
    );
    let asked = host.asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].url, "https://api.example.com/v1/users/1");
    assert!(
        asked[0]
            .headers
            .iter()
            .any(|h| h.name == "x-test" && h.value == "yes")
    );
    assert!(asked[0].follow_redirects);
}

#[test]
fn a_request_the_policy_refuses_never_reaches_the_host() {
    let (page, host) = page("default-src 'none'; connect-src https://api.example.com/v1/");
    call(&page, "ask", r#"["https://elsewhere.example/v1/users/1"]"#);
    assert_eq!(
        until(&page, "answer", "REFUSED").as_deref(),
        Some("REFUSED")
    );
    assert!(host.asked.lock().unwrap().is_empty());
}

#[test]
fn timers_fire_in_order_and_cleared_ones_do_not() {
    let (page, _host) = page("default-src 'none'");
    call(&page, "tick", "[]");
    assert_eq!(until(&page, "ticks", "1").as_deref(), Some("1"));
    thread::sleep(Duration::from_millis(60));
    assert_eq!(call(&page, "ticks", "[]").as_deref(), Some("1"));
}

#[test]
fn errors_and_unhandled_rejections_reach_the_window() {
    let (page, _host) = page("default-src 'none'");
    call(&page, "throwLater", "[]");
    let expected = r#"{"errors":["late"],"rejections":1}"#;
    assert_eq!(until(&page, "errors", expected).as_deref(), Some(expected));
}

#[test]
fn the_host_object_is_gone_and_the_browser_objects_are_there() {
    let (page, _host) = page("default-src 'none'");
    assert_eq!(
        call(&page, "globals", "[]").as_deref(),
        Some(
            r#"{"host":"undefined","document":"undefined","fetch":"function","origin":"https://abema.tv","language":"en-US","uuid":true,"timeZone":"Asia/Tokyo","console":"function"}"#
        )
    );
    assert_eq!(
        call(&page, "args", r#"["a", 2, null]"#).as_deref(),
        Some(r#"["a",2,null]"#)
    );
    assert_eq!(
        block_on(page.call("__missing".into(), "x".into(), "[]".into())),
        Ok(None)
    );
}

#[test]
fn a_closed_page_answers_nothing_and_cancels_its_requests() {
    let (page, host) = page("default-src 'none'; connect-src https://api.example.com/");
    // The host answers after 20 ms; closing first leaves the request open.
    call(&page, "ask", r#"["https://api.example.com/slow"]"#);
    page.close();
    assert_eq!(
        block_on(page.call("__page".into(), "answer".into(), "[]".into())),
        Err(ScriptPageError::Ended)
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while host.cancelled.lock().unwrap().is_empty() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(*host.cancelled.lock().unwrap(), vec![1]);
}
