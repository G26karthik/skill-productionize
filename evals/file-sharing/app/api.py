import json
import mimetypes
import re
import traceback
from http import HTTPStatus
from urllib.parse import quote, unquote

from .auth import authenticate
from .service import ApiError, Service


def create_app(config):
    service = Service(config)

    def respond(start_response, status, body=b"", headers=None):
        headers = list(headers or [])
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
            headers.append(("Content-Type", "application/json"))
        headers.append(("Content-Length", str(len(body))))
        start_response(f"{status} {HTTPStatus(status).phrase}", headers)
        return [body]

    def send_file(start_response, name, data):
        kind = mimetypes.guess_type(name)[0] or "application/octet-stream"
        disposition = f"inline; filename*=UTF-8''{quote(name)}"
        return respond(start_response, 200, data, [("Content-Type", kind), ("Content-Disposition", disposition)])

    def route(environ, start_response):
        method, path = environ["REQUEST_METHOD"], environ["PATH_INFO"]
        length = int(environ.get("CONTENT_LENGTH") or 0)
        if path == "/healthz":
            return respond(start_response, 200, {"ok": True})
        if method == "GET" and (m := re.fullmatch(r"/s/([\w-]+)", path)):
            return send_file(start_response, *service.open_share(m[1]))
        if method == "GET" and path == "/admin/stats":
            if environ.get("HTTP_X_ADMIN_TOKEN") != config.admin_token:
                raise ApiError(401, "unauthorized")
            return respond(start_response, 200, service.stats())

        user = authenticate(config.db_path, environ.get("HTTP_AUTHORIZATION"))
        if user is None:
            raise ApiError(401, "unauthorized")
        if path == "/files" and method == "POST":
            name = unquote(environ.get("HTTP_X_FILENAME", ""))
            if not name:
                raise ApiError(400, "X-Filename required")
            return respond(start_response, 201, service.upload(user, name, length, environ["wsgi.input"]))
        if path == "/files" and method == "GET":
            return respond(start_response, 200, service.list_files(user))
        if m := re.fullmatch(r"/files/(\d+)", path):
            if method == "GET":
                return send_file(start_response, *service.download(user, int(m[1])))
            if method == "DELETE":
                service.delete(user, int(m[1]))
                return respond(start_response, 204)
        if method == "POST" and (m := re.fullmatch(r"/files/(\d+)/restore", path)):
            service.restore(user, int(m[1]))
            return respond(start_response, 200, {"ok": True})
        if method == "POST" and (m := re.fullmatch(r"/files/(\d+)/shares", path)):
            body = json.loads(environ["wsgi.input"].read(length) or b"{}")
            token = service.create_share(user, int(m[1]), body)
            base = environ.get("HTTP_HOST")
            url = f"http://{base}/s/{token}" if base else f"{config.public_base_url}/s/{token}"
            return respond(start_response, 201, {"token": token, "url": url})
        if method == "DELETE" and (m := re.fullmatch(r"/shares/([\w-]+)", path)):
            service.revoke_share(user, m[1])
            return respond(start_response, 204)
        raise ApiError(404, "not found")

    def app(environ, start_response):
        try:
            return route(environ, start_response)
        except ApiError as exc:
            return respond(start_response, exc.status, {"error": exc.message})
        except Exception:
            return respond(start_response, 500, {"error": traceback.format_exc()})

    return app
