//! Writes `providers/jsa/rikishi-names.json`, the names-only rikishi lists the
//! app ships for the sumo glossary (#1752).
//!
//! It reads the Japan Sumo Association's current English banzuke (all six
//! divisions) and, for each rikishi whose kanji and reading are not already
//! known under the same id and romaji, the rikishi's Japanese profile page.
//! The core parses both and keeps only each rikishi's id, kanji, kana and
//! official romaji; the lists of the two most recent basho are written,
//! the current one and the newest one already shipped.
//!
//! Requests are sequential, at least `--interval-ms` apart (1000 at least,
//! 1500 by default), with a generic User-Agent and through `curl`. Parsed
//! names are cached in `--cache` (the banzuke per UTC day, each profile by
//! id and romaji), so a rerun fetches only what it lacks. Pages themselves
//! are never written.
//!
//! Usage: `cargo run --locked -p tachiai-jsa-names -- [--cache DIR]
//! [--output FILE] [--interval-ms N] [--allow-missing]`

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::thread::sleep;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tachiai_core::{
    GlossaryList, JsaBanzuke, JsaProfile, JsaProfileName, glossary_lists_entries,
    glossary_mismatches, glossary_new, jsa_banzuke_parse, jsa_banzuke_requests, jsa_names_list,
    jsa_names_needed, jsa_profile_name_parse, jsa_profile_url, sumo_names_recent,
};

const USER_AGENT: &str =
    "rikishi-names-list/0.1 (names-only list; sequential requests at least 1 s apart, cached)";
const MINIMUM_INTERVAL_MS: u64 = 1000;

struct Options {
    cache: PathBuf,
    output: PathBuf,
    interval: Duration,
    allow_missing: bool,
}

fn options() -> Result<Options, String> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut options = Options {
        cache: root.join("build/jsa-names"),
        output: root.join("providers/jsa/rikishi-names.json"),
        interval: Duration::from_millis(1500),
        allow_missing: false,
    };
    let mut arguments = std::env::args().skip(1);
    while let Some(argument) = arguments.next() {
        let mut value = || {
            arguments
                .next()
                .ok_or_else(|| format!("{argument} needs a value"))
        };
        match argument.as_str() {
            "--cache" => options.cache = PathBuf::from(value()?),
            "--output" => options.output = PathBuf::from(value()?),
            "--interval-ms" => {
                let milliseconds: u64 = value()?
                    .parse()
                    .map_err(|_| "--interval-ms takes milliseconds".to_owned())?;
                options.interval = Duration::from_millis(milliseconds.max(MINIMUM_INTERVAL_MS));
            }
            "--allow-missing" => options.allow_missing = true,
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(options)
}

/// Sequential requests, `interval` apart.
struct Fetcher {
    interval: Duration,
    last: Option<Instant>,
    count: usize,
}

impl Fetcher {
    fn fetch(&mut self, url: &str, form: Option<&str>) -> Result<String, String> {
        if let Some(last) = self.last {
            let due = last + self.interval;
            let now = Instant::now();
            if due > now {
                sleep(due - now);
            }
        }
        let mut command = Command::new("curl");
        command.args([
            "--silent",
            "--show-error",
            "--fail",
            "--proto",
            "=https",
            "--max-time",
            "30",
            "--user-agent",
            USER_AGENT,
        ]);
        if let Some(form) = form {
            command.args(["--data-binary", form]);
        }
        command.arg(url);
        let output = command.output();
        self.last = Some(Instant::now());
        self.count += 1;
        let output = output.map_err(|error| format!("curl: {error}"))?;
        if !output.status.success() {
            return Err(format!(
                "{url}: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        String::from_utf8(output.stdout).map_err(|_| format!("{url}: not UTF-8"))
    }
}

/// Today's UTC date, `YYYY-MM-DD`.
fn utc_date() -> String {
    let days = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs() / 86_400) as i64;
    // Days to a civil date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

fn read_cached<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

fn write_cached<T: serde::Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let text = serde_json::to_string(value).map_err(|error| error.to_string())?;
    fs::write(path, text).map_err(|error| format!("{}: {error}", path.display()))
}

/// A cache file name's part for a romaji shikona.
fn file_part(shikona: &str) -> String {
    shikona
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect()
}

/// The lists as written: one entry per line.
fn written(lists: &[GlossaryList]) -> Result<String, String> {
    let mut text = String::from("{\n  \"lists\": [");
    for (index, list) in lists.iter().enumerate() {
        text.push_str(if index == 0 { "\n" } else { ",\n" });
        text.push_str(&format!(
            "    {{\n      \"edition\": {},\n      \"entries\": [",
            list.edition
        ));
        for (index, entry) in list.entries.iter().enumerate() {
            text.push_str(if index == 0 { "\n" } else { ",\n" });
            text.push_str("        ");
            text.push_str(&serde_json::to_string(entry).map_err(|error| error.to_string())?);
        }
        text.push_str("\n      ]\n    }");
    }
    text.push_str("\n  ]\n}\n");
    Ok(text)
}

fn run() -> Result<(), String> {
    let options = options()?;
    fs::create_dir_all(&options.cache)
        .map_err(|error| format!("{}: {error}", options.cache.display()))?;
    let mut fetcher = Fetcher {
        interval: options.interval,
        last: None,
        count: 0,
    };

    let date = utc_date();
    let mut divisions: Vec<JsaBanzuke> = Vec::new();
    for request in jsa_banzuke_requests() {
        let path = options
            .cache
            .join(format!("banzuke-{date}-{}.json", request.division));
        let division = match read_cached(&path) {
            Some(division) => division,
            None => {
                let body = fetcher.fetch(&request.url, Some(&request.form))?;
                let division = jsa_banzuke_parse(body).ok_or_else(|| {
                    format!("division {}: not a banzuke answer", request.division)
                })?;
                write_cached(&path, &division)?;
                division
            }
        };
        divisions.push(division);
    }

    let needed = jsa_names_needed(Vec::new(), divisions.clone());
    let mut profiles = Vec::new();
    let mut missing = Vec::new();
    for rikishi_id in &needed {
        let shikona = divisions
            .iter()
            .flat_map(|division| &division.rikishi)
            .find(|rikishi| rikishi.rikishi_id == *rikishi_id)
            .map(|rikishi| file_part(&rikishi.shikona))
            .unwrap_or_default();
        let path = options
            .cache
            .join(format!("profile-{rikishi_id}-{shikona}.json"));
        let name: Option<JsaProfileName> = match read_cached(&path) {
            Some(name) => Some(name),
            None => match fetcher.fetch(&jsa_profile_url(*rikishi_id), None) {
                Ok(body) => {
                    let name = jsa_profile_name_parse(body);
                    if let Some(name) = &name {
                        write_cached(&path, name)?;
                    }
                    name
                }
                Err(error) => {
                    eprintln!("{error}");
                    None
                }
            },
        };
        match name {
            Some(name) => profiles.push(JsaProfile {
                rikishi_id: *rikishi_id,
                name,
            }),
            None => missing.push(*rikishi_id),
        }
    }
    println!(
        "{} requests; {} profiles needed, {} missing",
        fetcher.count,
        needed.len(),
        missing.len()
    );
    if !missing.is_empty() {
        println!("missing rikishi ids: {missing:?}");
        if !options.allow_missing {
            return Err("profiles are missing; rerun, or pass --allow-missing".to_owned());
        }
    }

    let list = jsa_names_list(divisions, Vec::new(), profiles)
        .ok_or("the divisions are from different basho; rerun after removing today's cache")?;
    let lists = sumo_names_recent(vec![list]);
    for list in &lists {
        println!("basho {}: {} rikishi", list.edition, list.entries.len());
    }
    let glossary = glossary_new(glossary_lists_entries(lists.clone()), Vec::new());
    for mismatch in glossary_mismatches(&glossary) {
        println!(
            "spelling differs from the reading: {} {} (JSA {})",
            mismatch.source, mismatch.romaji, mismatch.english
        );
    }
    fs::write(&options.output, written(&lists)?)
        .map_err(|error| format!("{}: {error}", options.output.display()))?;
    println!("wrote {}", options.output.display());
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
