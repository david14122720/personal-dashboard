//! `GET /api/exercise/stats` — S5 metrics through the single shared metrics
//! service. The range parser accepts `Nd` with `1 <= N <= 365` (default 30d).
//! Fixed 7d/14d/30d windows that S5 mandates are always present alongside the
//! requested range.

use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

use crate::error::AppError;
use crate::exercise::dates::today_bogota;
use crate::exercise::metrics;
use crate::exercise::models::StatsQuery;
use crate::exercise::profile;
use crate::exercise::validation::parse_stats_range;

pub async fn get_stats(
    pool: &PgPool,
    user_id: Uuid,
    query: &StatsQuery,
) -> Result<Value, AppError> {
    let range_days = parse_stats_range(query.range.as_deref())?;
    let today = today_bogota();
    let profile = profile::get_profile(pool, user_id).await?;
    let complete = profile::is_profile_complete(profile.as_ref());
    let data = metrics::load_metrics_data(pool, user_id).await?;
    Ok(metrics::compute_stats(&data, today, range_days, complete))
}
