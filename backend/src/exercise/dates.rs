//! Calendar helpers for the exercise module.
//!
//! Every calendar decision (today, week bounds, rolling windows, session day)
//! uses America/Bogota (UTC-05:00, no DST since 1993), matching `finance::dates`
//! and the frontend `lib/exercise` helpers. The fixed offset is reused from
//! `finance::dates` so there is a single Bogota clock in the backend.

use chrono::{DateTime, Datelike, Duration, NaiveDate, Utc};

pub use crate::finance::dates::{today_bogota, today_bogota_at};

/// The Bogota calendar date of a UTC instant (`instant - 5h`).
pub fn bogota_date_of(instant: DateTime<Utc>) -> NaiveDate {
    today_bogota_at(instant)
}

/// First instant (UTC) of a Bogota calendar day: local 00:00 = 05:00 UTC.
#[allow(dead_code)]
pub fn bogota_day_start_utc(date: NaiveDate) -> DateTime<Utc> {
    date.and_hms_opt(0, 0, 0)
        .expect("midnight exists")
        .and_utc()
        + Duration::hours(5)
}

/// First instant (UTC) strictly after a Bogota calendar day: next local 00:00.
#[allow(dead_code)]
pub fn bogota_day_end_exclusive_utc(date: NaiveDate) -> DateTime<Utc> {
    match date.succ_opt() {
        Some(next) => bogota_day_start_utc(next),
        None => DateTime::<Utc>::MAX_UTC,
    }
}

/// Monday and Sunday of the ISO calendar week containing `date`.
pub fn week_bounds(date: NaiveDate) -> (NaiveDate, NaiveDate) {
    let offset = i64::from(date.weekday().num_days_from_monday());
    let start = date
        .checked_sub_days(chrono::Days::new(offset as u64))
        .unwrap_or(date);
    let end = start
        .checked_add_days(chrono::Days::new(6))
        .unwrap_or(start);
    (start, end)
}

/// First day of an inclusive `days`-day window ending at `today`.
///
/// `days = 1` is `[today, today]`; `days = 7` is `[today - 6, today]`.
pub fn window_from(today: NaiveDate, days: i64) -> NaiveDate {
    let back = (days.max(1) - 1) as u64;
    today.checked_sub_days(chrono::Days::new(back)).unwrap_or(today)
}

/// Add `days` calendar days to `date` defensively.
pub fn add_days(date: NaiveDate, days: i64) -> NaiveDate {
    if days >= 0 {
        date.checked_add_days(chrono::Days::new(days as u64))
            .unwrap_or(date)
    } else {
        date.checked_sub_days(chrono::Days::new((-days) as u64))
            .unwrap_or(date)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn bogota_date_is_utc_minus_five() {
        let late_utc = Utc.with_ymd_and_hms(2026, 10, 4, 2, 30, 0).unwrap();
        // 02:30 UTC is still 21:30 the previous day in Bogota.
        assert_eq!(
            bogota_date_of(late_utc),
            NaiveDate::from_ymd_opt(2026, 10, 3).unwrap()
        );
    }

    #[test]
    fn bogota_day_bounds_are_five_hours_utc() {
        let day = NaiveDate::from_ymd_opt(2026, 10, 4).unwrap();
        assert_eq!(
            bogota_day_start_utc(day),
            Utc.with_ymd_and_hms(2026, 10, 4, 5, 0, 0).unwrap()
        );
        assert_eq!(
            bogota_day_end_exclusive_utc(day),
            Utc.with_ymd_and_hms(2026, 10, 5, 5, 0, 0).unwrap()
        );
    }

    #[test]
    fn week_bounds_are_monday_to_sunday() {
        // 2026-10-04 is a Sunday.
        let sunday = NaiveDate::from_ymd_opt(2026, 10, 4).unwrap();
        let (start, end) = week_bounds(sunday);
        assert_eq!(start, NaiveDate::from_ymd_opt(2026, 9, 28).unwrap());
        assert_eq!(end, sunday);
        let monday = NaiveDate::from_ymd_opt(2026, 9, 28).unwrap();
        assert_eq!(week_bounds(monday), (monday, sunday));
    }

    #[test]
    fn window_from_is_inclusive_n_days() {
        let today = NaiveDate::from_ymd_opt(2026, 10, 4).unwrap();
        assert_eq!(window_from(today, 1), today);
        assert_eq!(
            window_from(today, 7),
            NaiveDate::from_ymd_opt(2026, 9, 28).unwrap()
        );
    }
}
