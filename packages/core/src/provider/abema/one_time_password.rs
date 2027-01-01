//! ABEMA's sign-in with an account's ID and a one-time password (#2040): a
//! TV's sign-in beside the QR code, and Android's debug trial. A static reading of ABEMA's web app (build
//! `v26.1210.0`) found the request: `POST /api/auth/login/oneTimePassword`
//! with the guest's bearer and the JSON body `login_target_user_id`,
//! `one_time_password` and `device_type` 3 (its `DEVICE_TYPE_WEB`, as the
//! device token's body sends it). The user issues the password on a phone or
//! computer signed in to the account: 6 to 10 characters, once, for 10
//! minutes. ABEMA's web app reads a 404 as a wrong ID or password, a 409 as
//! that account already signed in and a 412 as a password already used;
//! which status an expired password gets is unknown.
//!
//! The web app reads the account's `user_id`, `access_token` and
//! `refresh_token` from a 200, the device token's fields, so the device
//! sign-in trial's readers of an approved answer apply to it
//! ([`super::abema_device_link_same_device`],
//! [`super::abema_device_link_renewal_body`]).
//!
//! The debug trial on the Android TV emulator (2027-01-01, #2040) saw a 200
//! with `access_token` and `user_id` only, a bearer naming the account and the
//! guest's device, and a `user_session` cookie (`Path=/`) whose renewal
//! worked: so a TV keeps and renews the account as after the QR sign-in
//! ([`abema_one_time_sign_in_check`]).
//!
//! The host sends the request once, never again by itself: the password works
//! once, so a lost answer may have spent it, and the user issues a new one.
//! It keeps the ID, password, bearers and cookies in memory and never saves
//! or logs the password. Only [`reveal_abema_one_time_password_login_body`]
//! returns a secret; everything else is a closed word, a flag or a count.

use super::AbemaAccountError::{self, Refused};
use super::account::{account_id, object};
use super::device_link::{AbemaDeviceLinkGrant, grant};
use super::device_session::{AbemaDeviceSessionAnswer, session_grant_check};
use super::guest::{AbemaDeviceTokenRefusal, abema_device_token_refusal};
use crate::AbemaAccountFailure;
use crate::export;

/// The longest answer read.
const ANSWER_BYTES: usize = 65536;
/// The shortest and longest one-time password ABEMA issues.
const PASSWORD_CHARS: std::ops::RangeInclusive<usize> = 6..=10;

/// A field the user types for the sign-in.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaOneTimeSignInField {
    /// The account's ABEMA ID, its user ID: 1 to 256 of `[A-Za-z0-9_-]`.
    Id,
    /// The one-time password: 6 to 10 ASCII letters or digits.
    Password,
}

fn field_valid(field: AbemaOneTimeSignInField, value: &str) -> bool {
    match field {
        AbemaOneTimeSignInField::Id => account_id(value),
        AbemaOneTimeSignInField::Password => {
            PASSWORD_CHARS.contains(&value.len())
                && value.bytes().all(|byte| byte.is_ascii_alphanumeric())
        }
    }
}

/// Whether `value` has the shape of `field`. ABEMA's own rules for issuing
/// a password (not the ID, not one repeated character, not a sequence) are
/// not checked: a password that breaks them was never issued.
#[export]
pub fn abema_one_time_sign_in_field_valid(field: AbemaOneTimeSignInField, value: String) -> bool {
    field_valid(field, &value)
}

/// The sign-in request's JSON body (secret):
/// `{"login_target_user_id":"<user_id>","one_time_password":"<password>","device_type":3}`.
/// Refused unless both fields are valid
/// ([`abema_one_time_sign_in_field_valid`]), so nothing needs escaping.
#[export]
pub fn reveal_abema_one_time_password_login_body(
    user_id: String,
    password: String,
) -> Result<String, AbemaAccountError> {
    if !field_valid(AbemaOneTimeSignInField::Id, &user_id)
        || !field_valid(AbemaOneTimeSignInField::Password, &password)
    {
        return Err(Refused);
    }
    Ok(format!(
        "{{\"login_target_user_id\":\"{user_id}\",\"one_time_password\":\"{password}\",\"device_type\":3}}"
    ))
}

/// What the sign-in's status means, as ABEMA's web app reads it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaOneTimeSignInStep {
    /// 200: ABEMA answered as for a sign-in; the grant says what came back.
    SignedIn,
    /// 404: a wrong ID or password.
    WrongCredentials,
    /// 409: that account is already signed in here.
    AlreadySignedIn,
    /// 412: the password was already used.
    PasswordUsed,
    /// 429 or 5xx: no usable answer.
    Unanswered,
    /// Any other status.
    Unrecognized,
}

/// A sign-in answer: its meaning, a refusal body's closed words and a 200
/// body's shape.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaOneTimeSignInAnswer {
    pub step: AbemaOneTimeSignInStep,
    /// For another status than 200 whose body the host read, in the device
    /// token refusal's closed words ([`super::abema_device_token_refusal`]).
    pub refusal: Option<AbemaDeviceTokenRefusal>,
    /// For a 200 whose body is a JSON object of at most 64 KiB, read as the
    /// device sign-in trial reads an approved answer
    /// ([`super::abema_device_link_answer`]): which known fields are present,
    /// how many others, a coarse lifetime, whether it is the guest's own
    /// account and whether its bearer names the account.
    pub grant: Option<AbemaDeviceLinkGrant>,
}

/// Reads the sign-in's answer for the guest `guest_id`, whose bearer sent
/// it, at wall time `now_ms`. `body` is `None` when the host did not read it.
#[export]
pub fn abema_one_time_sign_in_answer(
    status: i32,
    body: Option<String>,
    guest_id: String,
    now_ms: i64,
) -> AbemaOneTimeSignInAnswer {
    use AbemaOneTimeSignInStep as Step;
    if status == 200 {
        let value = body.and_then(|body| object(&body, ANSWER_BYTES).ok());
        return AbemaOneTimeSignInAnswer {
            step: Step::SignedIn,
            refusal: None,
            grant: value.map(|value| grant(&value, &guest_id, now_ms)),
        };
    }
    let step = match status {
        404 => Step::WrongCredentials,
        409 => Step::AlreadySignedIn,
        412 => Step::PasswordUsed,
        429 | 500..=599 => Step::Unanswered,
        _ => Step::Unrecognized,
    };
    AbemaOneTimeSignInAnswer {
        step,
        refusal: body.map(abema_device_token_refusal),
        grant: None,
    }
}

/// How a TV's ID and one-time password sign-in failed (#2040): ABEMA's three
/// refusals the web app names, or an account failure as the QR sign-in's.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaOneTimeSignInFailure {
    /// 404: a wrong ID or password.
    WrongCredentials,
    /// 409: that account is already signed in.
    AlreadySignedIn,
    /// 412: the password was already used.
    PasswordUsed,
    /// Anything else, as the QR sign-in fails.
    Account { failure: AbemaAccountFailure },
}

/// The account failure a sign-in's `failure` leaves the account section
/// with: ABEMA's three refusals are refusals.
#[export]
pub fn abema_one_time_sign_in_account_failure(
    failure: AbemaOneTimeSignInFailure,
) -> AbemaAccountFailure {
    use AbemaOneTimeSignInFailure as F;
    match failure {
        F::WrongCredentials | F::AlreadySignedIn | F::PasswordUsed => AbemaAccountFailure::Refused,
        F::Account { failure } => failure,
    }
}

/// Whether a TV keeps a sign-in answer, and how the sign-in fails otherwise.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaOneTimeSignInCheck {
    pub accepted: bool,
    /// `None` exactly when accepted.
    pub failure: Option<AbemaOneTimeSignInFailure>,
}

/// Whether a TV keeps the sign-in's answer for the guest `guest_id`, whose
/// bearer `guest_bearer` sent it, at wall time `now_ms` (#2040). A 200 is kept
/// as the QR sign-in's approved answer is
/// ([`super::abema_device_sign_in_grant_check`]): its fields, not the guest's
/// account, a bearer naming the account and the guest's device with an expiry
/// ahead, and a `user_session` cookie that reaches the renewal (a cookie
/// without its own `Path` defaults to `/api/auth/login`). Without a body, or
/// when that check refuses or finds it expired, it fails so. 404, 409 and 412
/// are ABEMA's refusals as its web app reads them
/// ([`abema_one_time_sign_in_answer`]); 429 and 5xx are temporary and
/// anything else refused. Nothing is retried: the password may be spent.
#[export]
pub fn abema_one_time_sign_in_check(
    status: i32,
    body: Option<String>,
    set_cookie: Vec<String>,
    guest_id: String,
    guest_bearer: String,
    now_ms: i64,
) -> AbemaOneTimeSignInCheck {
    use AbemaOneTimeSignInFailure as F;
    let account = |failure| F::Account { failure };
    let failure = match status {
        200 => match body {
            Some(body) => session_grant_check(
                AbemaDeviceSessionAnswer::OneTimePassword,
                body,
                set_cookie,
                guest_id,
                guest_bearer,
                now_ms,
            )
            .failure
            .map(account),
            None => Some(account(AbemaAccountFailure::Refused)),
        },
        404 => Some(F::WrongCredentials),
        409 => Some(F::AlreadySignedIn),
        412 => Some(F::PasswordUsed),
        429 | 500..=599 => Some(account(AbemaAccountFailure::Temporary)),
        _ => Some(account(AbemaAccountFailure::Refused)),
    };
    AbemaOneTimeSignInCheck {
        accepted: failure.is_none(),
        failure,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passwords_are_six_to_ten_ascii_letters_or_digits() {
        let valid = |value: &str| {
            abema_one_time_sign_in_field_valid(AbemaOneTimeSignInField::Password, value.to_owned())
        };
        assert!(valid("a1B2c3"));
        assert!(valid("a1B2c3d4e5"));
        for refused in ["a1B2c", "a1B2c3d4e5f", "a1B2c-", "a1B2 c3", "a1B2c３", ""] {
            assert!(!valid(refused), "{refused}");
        }
    }

    #[test]
    fn the_body_is_written_only_for_valid_fields() {
        assert_eq!(
            reveal_abema_one_time_password_login_body("user_1-A".into(), "abc123".into()),
            Ok(
                "{\"login_target_user_id\":\"user_1-A\",\"one_time_password\":\"abc123\",\"device_type\":3}"
                    .to_owned()
            )
        );
        for (id, password) in [
            ("user\"1", "abc123"),
            ("user_1-A", "abc\"12"),
            ("", "abc123"),
            ("user_1-A", "abc12"),
        ] {
            assert_eq!(
                reveal_abema_one_time_password_login_body(id.into(), password.into()),
                Err(Refused)
            );
        }
    }

    #[test]
    fn statuses_are_read_as_the_web_app_reads_them() {
        let step = |status| {
            abema_one_time_sign_in_answer(status, None, "guest-1".into(), 1_700_000_000_000).step
        };
        use AbemaOneTimeSignInStep as Step;
        assert_eq!(step(200), Step::SignedIn);
        assert_eq!(step(404), Step::WrongCredentials);
        assert_eq!(step(409), Step::AlreadySignedIn);
        assert_eq!(step(412), Step::PasswordUsed);
        assert_eq!(step(429), Step::Unanswered);
        assert_eq!(step(503), Step::Unanswered);
        assert_eq!(step(400), Step::Unrecognized);
        assert_eq!(step(302), Step::Unrecognized);
    }

    const NOW: i64 = 1_700_000_000_000;
    const GUEST: &str = "CANARY-header.eyJzdWIiOiJndWVzdC0xIiwiZXhwIjoxNzAwMDUwMDAwLCJkZXYiOiJkZXZpY2UtMSJ9.CANARY-signature";
    const ACCOUNT: &str = "CANARY-header.eyJzdWIiOiJ1c2VyXzEtQSIsImV4cCI6MTcwMDA1MDAwMCwiZGV2IjoiZGV2aWNlLTEifQ.CANARY-signature";
    const OTHER_DEVICE: &str = "CANARY-header.eyJzdWIiOiJ1c2VyXzEtQSIsImV4cCI6MTcwMDA1MDAwMCwiZGV2IjoiZGV2aWNlLTMifQ.CANARY-signature";
    const COOKIE: &str = "user_session=CANARY-cookie-1; Path=/; HttpOnly; Secure; SameSite=Strict";

    fn body(bearer: &str, user_id: &str) -> String {
        format!("{{\"access_token\":\"{bearer}\",\"user_id\":\"{user_id}\"}}")
    }

    fn check(
        status: i32,
        body: Option<String>,
        cookies: &[&str],
    ) -> Option<AbemaOneTimeSignInFailure> {
        let cookies = cookies.iter().map(|cookie| (*cookie).to_owned()).collect();
        let checked = abema_one_time_sign_in_check(
            status,
            body,
            cookies,
            "guest-1".into(),
            GUEST.into(),
            NOW,
        );
        assert_eq!(checked.accepted, checked.failure.is_none());
        checked.failure
    }

    #[test]
    fn a_sign_in_is_kept_as_the_qr_sign_in_keeps_its_grant() {
        use AbemaOneTimeSignInFailure as F;
        let refused = Some(F::Account {
            failure: AbemaAccountFailure::Refused,
        });
        assert_eq!(check(200, Some(body(ACCOUNT, "user_1-A")), &[COOKIE]), None);
        // Without the session cookie, or one whose default path (the
        // sign-in's directory) does not reach the renewal.
        assert_eq!(check(200, Some(body(ACCOUNT, "user_1-A")), &[]), refused);
        assert_eq!(
            check(
                200,
                Some(body(ACCOUNT, "user_1-A")),
                &["user_session=CANARY-cookie-1; HttpOnly"]
            ),
            refused
        );
        // The guest's own account, or a bearer for another device.
        assert_eq!(check(200, Some(body(GUEST, "guest-1")), &[COOKIE]), refused);
        assert_eq!(
            check(200, Some(body(OTHER_DEVICE, "user_1-A")), &[COOKIE]),
            refused
        );
        assert_eq!(check(200, None, &[COOKIE]), refused);
        let expired = abema_one_time_sign_in_check(
            200,
            Some(body(ACCOUNT, "user_1-A")),
            vec![COOKIE.into()],
            "guest-1".into(),
            GUEST.into(),
            1_700_050_000_000,
        );
        assert_eq!(
            expired.failure,
            Some(F::Account {
                failure: AbemaAccountFailure::Expired
            })
        );
    }

    #[test]
    fn refusals_are_read_as_the_web_app_reads_them() {
        use AbemaOneTimeSignInFailure as F;
        let account = |failure| Some(F::Account { failure });
        assert_eq!(check(404, None, &[]), Some(F::WrongCredentials));
        assert_eq!(check(409, None, &[]), Some(F::AlreadySignedIn));
        assert_eq!(check(412, None, &[COOKIE]), Some(F::PasswordUsed));
        assert_eq!(
            check(429, None, &[]),
            account(AbemaAccountFailure::Temporary)
        );
        assert_eq!(
            check(503, None, &[]),
            account(AbemaAccountFailure::Temporary)
        );
        assert_eq!(check(400, None, &[]), account(AbemaAccountFailure::Refused));
        assert_eq!(check(302, None, &[]), account(AbemaAccountFailure::Refused));
        for failure in [F::WrongCredentials, F::AlreadySignedIn, F::PasswordUsed] {
            assert_eq!(
                abema_one_time_sign_in_account_failure(failure),
                AbemaAccountFailure::Refused
            );
        }
        assert_eq!(
            abema_one_time_sign_in_account_failure(F::Account {
                failure: AbemaAccountFailure::Temporary
            }),
            AbemaAccountFailure::Temporary
        );
    }
}
