//! The bot on a port of its own.

use std::convert::Infallible;
use std::time::Duration;

use bytes::Bytes;
use http::{Request, Response, StatusCode};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::TcpListener;

use crate::bot::{Bot, BotBody};

/// Serves the bot over HTTP/1.1 on `listener`, for as long as the future is polled. Only `path` reaches it; anything else is 404.
pub async fn serve(bot: Bot, listener: TcpListener, path: &str) -> std::io::Result<()> {
    let path: std::sync::Arc<str> = path.into();
    loop {
        let stream = match listener.accept().await {
            Ok((stream, _)) => stream,
            Err(error) => {
                // One connection's failure, or too many open files: neither ends the server.
                tracing::warn!(%error, "kolta bot: accept failed");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        // A stream's small events go out as they come.
        let _ = stream.set_nodelay(true);
        let (bot, path) = (bot.clone(), path.clone());
        tokio::spawn(async move {
            let service = service_fn(|request: Request<Incoming>| {
                let (bot, path) = (bot.clone(), path.clone());
                async move {
                    if request.uri().path() == &*path {
                        return Ok::<_, Infallible>(bot.handle(request).await);
                    }
                    let mut response = Response::new(empty());
                    *response.status_mut() = StatusCode::NOT_FOUND;
                    Ok(response)
                }
            });
            let mut http = hyper::server::conn::http1::Builder::new();
            http.timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(30));
            // An error here is a client that went away, or a stream the bot cut on purpose.
            if let Err(error) = http.serve_connection(TokioIo::new(stream), service).await {
                tracing::debug!(%error, "kolta bot: connection ended");
            }
        });
    }
}

pub(crate) fn empty() -> BotBody {
    http_body_util::Empty::<Bytes>::new().map_err(|never| match never {}).boxed_unsync()
}
