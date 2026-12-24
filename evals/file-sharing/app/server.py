from socketserver import ThreadingMixIn
from wsgiref.simple_server import WSGIServer, make_server

from .api import create_app
from .config import Config


class ThreadingServer(ThreadingMixIn, WSGIServer):
    daemon_threads = True
    request_queue_size = 64


def main():
    config = Config()
    with make_server(config.host, config.port, create_app(config), server_class=ThreadingServer) as httpd:
        print(f"listening on {config.host}:{config.port}", flush=True)
        httpd.serve_forever()


if __name__ == "__main__":
    main()
