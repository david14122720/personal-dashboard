use axum::{http::StatusCode, response::IntoResponse, Json};
use serde_json::json;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("unauthorized")]
    Auth,
    #[error("cross-origin request rejected")]
    Csrf,
    #[error("validation error")]
    Validation(String),
    #[error("forbidden")]
    Forbidden(String),
    #[error("not found")]
    NotFound,
    #[error("conflict")]
    Conflict(String),
    #[error("internal error")]
    Internal,
    #[error("rate limited")]
    RateLimited(u64),
    #[error("MFA is not configured")]
    MfaNotConfigured,
    #[error("service unavailable")]
    ServiceUnavailable,
}

impl AppError {
    fn status_and_code(&self) -> (StatusCode, &'static str) {
        match self {
            Self::Auth => (StatusCode::UNAUTHORIZED, "UNAUTHORIZED"),
            Self::Csrf => (StatusCode::FORBIDDEN, "CSRF_FORBIDDEN"),
            Self::Validation(_) => (StatusCode::UNPROCESSABLE_ENTITY, "VALIDATION_ERROR"),
            Self::Forbidden(_) => (StatusCode::FORBIDDEN, "FORBIDDEN"),
            Self::NotFound => (StatusCode::NOT_FOUND, "NOT_FOUND"),
            Self::Conflict(_) => (StatusCode::CONFLICT, "CONFLICT"),
            Self::RateLimited(_) => (StatusCode::TOO_MANY_REQUESTS, "RATE_LIMITED"),
            Self::Internal => (StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL_ERROR"),
            Self::MfaNotConfigured => (StatusCode::SERVICE_UNAVAILABLE, "MFA_NOT_CONFIGURED"),
            Self::ServiceUnavailable => {
                (StatusCode::SERVICE_UNAVAILABLE, "SERVICE_UNAVAILABLE")
            }
        }
    }

    fn message(&self) -> String {
        match self {
            Self::Validation(msg) | Self::Conflict(msg) | Self::Forbidden(msg) => msg.clone(),
            Self::Auth => "Invalid credentials".to_string(),
            Self::Csrf => "Cross-origin request rejected".to_string(),
            Self::NotFound => "Not found".to_string(),
            Self::RateLimited(_) => "Too many requests".to_string(),
            Self::Internal => "Internal server error".to_string(),
            Self::MfaNotConfigured => "MFA is not configured".to_string(),
            Self::ServiceUnavailable => "Service unavailable".to_string(),
        }
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> axum::response::Response {
        let (status, code) = self.status_and_code();
        let retry = match self {
            Self::RateLimited(secs) => Some(secs),
            _ => None,
        };
        let body = Json(json!({
            "error": {
                "code": code,
                "message": self.message()
            }
        }));
        let mut resp = (status, body).into_response();
        if let Some(secs) = retry {
            resp.headers_mut().insert(
                axum::http::header::RETRY_AFTER,
                axum::http::HeaderValue::from_str(&secs.to_string()).unwrap(),
            );
        }
        resp
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::response::IntoResponse;

    #[test]
    fn auth_maps_to_401() {
        let resp = AppError::Auth.into_response();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn validation_maps_to_422() {
        let resp = AppError::Validation("bad".into()).into_response();
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[test]
    fn forbidden_maps_to_403_with_its_code_and_message() {
        let err = AppError::Forbidden("solo el dueño puede editar".into());
        let (status, code) = err.status_and_code();
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(code, "FORBIDDEN");
        assert_eq!(err.message(), "solo el dueño puede editar");
    }

    #[test]
    fn internal_maps_to_500_with_generic_message() {
        let (status, code) = AppError::Internal.status_and_code();
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(code, "INTERNAL_ERROR");
        assert_eq!(AppError::Internal.message(), "Internal server error");
    }

    #[test]
    fn mfa_not_configured_maps_to_503_with_its_code() {
        let (status, code) = AppError::MfaNotConfigured.status_and_code();
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(code, "MFA_NOT_CONFIGURED");
        assert_eq!(AppError::MfaNotConfigured.message(), "MFA is not configured");
    }

    #[test]
    fn service_unavailable_maps_to_503_with_its_code() {
        let (status, code) = AppError::ServiceUnavailable.status_and_code();
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(code, "SERVICE_UNAVAILABLE");
        assert_eq!(AppError::ServiceUnavailable.message(), "Service unavailable");
    }
}
