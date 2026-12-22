"""The bot on a port of its own, with uvicorn (``pip install "kolta-sdk[serve]"``)."""

from __future__ import annotations

from .bot import Bot, Receive, Scope, Send


def serve(bot: Bot, *, port: int, path: str = "/", host: str = "0.0.0.0") -> None:
    """Serves the bot until the process is told to stop. Only ``path`` reaches it; anything else is 404."""
    import uvicorn

    async def app(scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["path"] != path:
            await send({"type": "http.response.start", "status": 404, "headers": [(b"content-length", b"0")]})
            await send({"type": "http.response.body", "body": b""})
            return
        await bot(scope, receive, send)

    uvicorn.run(app, host=host, port=port, log_level="warning")
