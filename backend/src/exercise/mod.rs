//! Exercise module backend (phase 2a): service layer, shared metrics service
//! and REST-facing domain modules. HTTP handlers live in `routes::exercise`
//! and are thin wrappers over these services.

pub mod body;
pub mod catalog;
pub mod context;
pub mod dates;
pub mod measurements;
pub mod media;
pub mod metrics;
pub mod models;
pub mod profile;
pub mod sessions;
pub mod snapshots;
pub mod stats;
pub mod validation;
pub mod workouts;

#[cfg(test)]
mod api_tests;
