import os


class Config:
    def __init__(self, env=None):
        env = os.environ if env is None else env
        self.db_path = env.get("DB_PATH", "sharebox.db")
        self.data_dir = env.get("DATA_DIR", "data")
        self.host = env.get("HOST", "127.0.0.1")
        self.port = int(env.get("PORT", "8000"))
        self.public_base_url = env.get("PUBLIC_BASE_URL", "http://127.0.0.1:8000")
        self.quota_bytes = int(env.get("QUOTA_BYTES", str(100 * 1024 * 1024)))
        self.max_upload_bytes = int(env.get("MAX_UPLOAD_BYTES", str(10 * 1024 * 1024)))
        self.retention_seconds = int(env.get("RETENTION_SECONDS", str(30 * 86400)))
        self.retry_base = int(env.get("WEBHOOK_RETRY_BASE_SECONDS", "30"))
        self.allow_private_webhooks = env.get("ALLOW_PRIVATE_WEBHOOKS") == "1"
        self.admin_token = env.get("ADMIN_TOKEN", "changeme")
