//! The page's `connect-src`, as a browser applies it to what the page's
//! scripts ask (CSP Level 3, "Does url match expression"): the requests a
//! web view would let through, and no others.

/// One source of `connect-src`.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Source {
    /// `'self'`: the page's own origin.
    Own,
    /// A scheme, a host (`*.` for its subdomains) and a port, with a path that
    /// is exact or, ending in `/`, a prefix.
    Url {
        scheme: String,
        host: String,
        wildcard: bool,
        port: Option<u16>,
        path: String,
    },
}

/// What a page may ask.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Policy {
    origin: Option<Origin>,
    sources: Vec<Source>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Origin {
    scheme: String,
    host: String,
    port: u16,
}

/// The parts of an absolute URL that matching uses.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Parts {
    scheme: String,
    host: String,
    port: u16,
    path: String,
}

fn default_port(scheme: &str) -> Option<u16> {
    match scheme {
        "https" | "wss" => Some(443),
        "http" | "ws" => Some(80),
        _ => None,
    }
}

/// Reads `scheme://host[:port][path][?query][#fragment]`, without user
/// information, which no request of a page may carry.
fn parts(url: &str) -> Option<Parts> {
    let (scheme, rest) = url.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme.is_empty()
        || !scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))
    {
        return None;
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    // Host names only: an address in brackets has no use here.
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, Some(port.parse::<u16>().ok()?)),
        None => (authority, None),
    };
    if host.is_empty() || host.contains(['[', ']']) {
        return None;
    }
    let port = port.or_else(|| default_port(&scheme))?;
    let path_end = tail.find(['?', '#']).unwrap_or(tail.len());
    let path = if path_end == 0 {
        "/".to_owned()
    } else {
        tail[..path_end].to_owned()
    };
    Some(Parts {
        scheme,
        host: host.to_ascii_lowercase(),
        port,
        path,
    })
}

fn source(expression: &str) -> Option<Source> {
    if expression == "'self'" {
        return Some(Source::Own);
    }
    if expression.starts_with('\'') {
        return None;
    }
    let (scheme, rest) = expression.split_once("://")?;
    // As WebKit reads a source, its query and fragment are ignored: the
    // path before them is matched.
    let rest = &rest[..rest.find(['?', '#']).unwrap_or(rest.len())];
    let end = rest.find('/').unwrap_or(rest.len());
    let (authority, path) = rest.split_at(end);
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, Some(port.parse::<u16>().ok()?)),
        None => (authority, None),
    };
    let (wildcard, host) = match host.strip_prefix("*.") {
        Some(host) => (true, host),
        None => (false, host),
    };
    if host.is_empty() || host.contains('*') {
        return None;
    }
    Some(Source::Url {
        scheme: scheme.to_ascii_lowercase(),
        host: host.to_ascii_lowercase(),
        wildcard,
        port,
        path: path.to_owned(),
    })
}

impl Policy {
    /// The page at `address` with this content security policy. A policy
    /// without `connect-src` falls back to `default-src`, as browsers do.
    pub(crate) fn new(address: &str, policy: &str) -> Self {
        let origin = parts(address).map(|p| Origin {
            scheme: p.scheme,
            host: p.host,
            port: p.port,
        });
        let directive = |name: &str| {
            policy.split(';').map(str::trim).find_map(|directive| {
                let mut words = directive.split_ascii_whitespace();
                (words.next()?.eq_ignore_ascii_case(name))
                    .then(|| words.map(str::to_owned).collect::<Vec<_>>())
            })
        };
        let list = directive("connect-src")
            .or_else(|| directive("default-src"))
            .unwrap_or_default();
        let sources = if list.iter().any(|word| word == "'none'") {
            Vec::new()
        } else {
            list.iter().filter_map(|w| source(w)).collect()
        };
        Policy { origin, sources }
    }

    /// Whether the page may ask `url`.
    pub(crate) fn allows(&self, url: &str) -> bool {
        let Some(asked) = parts(url) else {
            return false;
        };
        self.sources.iter().any(|source| match source {
            Source::Own => self.origin.as_ref().is_some_and(|o| {
                o.scheme == asked.scheme && o.host == asked.host && o.port == asked.port
            }),
            Source::Url {
                scheme,
                host,
                wildcard,
                port,
                path,
            } => {
                let scheme_matches = *scheme == asked.scheme
                    || (scheme == "http" && asked.scheme == "https")
                    || (scheme == "ws"
                        && ["wss", "http", "https"].contains(&asked.scheme.as_str()));
                let host_matches = if *wildcard {
                    asked.host.ends_with(&format!(".{host}"))
                } else {
                    *host == asked.host
                };
                let port_matches = match port {
                    Some(port) => *port == asked.port,
                    None => {
                        default_port(scheme) == Some(asked.port)
                            || default_port(&asked.scheme) == Some(asked.port)
                    }
                };
                let path_matches = path.is_empty()
                    || path == "/"
                    || if path.ends_with('/') {
                        asked.path.starts_with(path.as_str())
                    } else {
                        asked.path == *path
                    };
                scheme_matches && host_matches && port_matches && path_matches
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::Policy;

    const PAGE: &str = "https://abema.tv/";

    #[test]
    fn exact_paths_prefixes_and_hosts() {
        let policy = Policy::new(
            PAGE,
            "default-src 'none'; script-src 'none'; connect-src https://api.example.com/v1/users/ \
             https://abema.tv/api/auth/login/guest; img-src 'none'",
        );
        assert!(policy.allows("https://api.example.com/v1/users/abc"));
        assert!(policy.allows("https://api.example.com/v1/users/abc?x=1"));
        assert!(!policy.allows("https://api.example.com/v1/user"));
        assert!(!policy.allows("https://api.example.com/v2/users/abc"));
        assert!(policy.allows("https://abema.tv/api/auth/login/guest"));
        assert!(!policy.allows("https://abema.tv/api/auth/login/guest/x"));
        assert!(!policy.allows("http://abema.tv/api/auth/login/guest"));
        assert!(!policy.allows("https://evil.example/v1/users/"));
        assert!(!policy.allows("https://api.example.com:8443/v1/users/abc"));
        assert!(!policy.allows("https://user@api.example.com/v1/users/abc"));
        assert!(!policy.allows("not a url"));
    }

    #[test]
    fn a_sources_query_is_ignored_as_webkit_ignores_it() {
        let policy = Policy::new(
            PAGE,
            "connect-src https://api.example.com/v1/media/slots/abc?include=x https://api.example.com/v1/search?q=a#f",
        );
        assert!(policy.allows("https://api.example.com/v1/media/slots/abc?include=x"));
        assert!(policy.allows("https://api.example.com/v1/media/slots/abc?other=y"));
        assert!(!policy.allows("https://api.example.com/v1/media/slots/abcd?include=x"));
        assert!(policy.allows("https://api.example.com/v1/search?q=b"));
    }

    #[test]
    fn none_self_and_fallback() {
        assert!(!Policy::new(PAGE, "connect-src 'none'").allows("https://abema.tv/"));
        assert!(Policy::new(PAGE, "connect-src 'self'").allows("https://abema.tv/anything"));
        assert!(!Policy::new(PAGE, "connect-src 'self'").allows("https://api.abema.tv/"));
        assert!(Policy::new(PAGE, "default-src https://a.example").allows("https://a.example/x"));
        assert!(!Policy::new(PAGE, "img-src https://a.example").allows("https://a.example/x"));
        assert!(
            Policy::new(PAGE, "connect-src https://*.example.com")
                .allows("https://a.b.example.com/x")
        );
        assert!(
            !Policy::new(PAGE, "connect-src https://*.example.com").allows("https://example.com/x")
        );
    }
}
