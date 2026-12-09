"""Storage access: s3://bucket/key URIs over S3-compatible storage (Garage, MinIO, AWS).

Credentials are per bucket, because Garage keys are bucket-scoped. For bucket
``bim`` the variables are ``S3_BIM_ACCESS_KEY`` / ``S3_BIM_SECRET_KEY`` (bucket
name upper-cased, non-alphanumerics -> ``_``); ``S3_ACCESS_KEY`` /
``S3_SECRET_KEY`` are the fallback. ``S3_ENDPOINT`` and ``S3_REGION`` are
shared. Addressing is path-style and signing SigV4 — Garage answers 403 to
SigV2 and 404 to virtual-host URLs behind a single hostname.
"""
from __future__ import annotations

import os
import re
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlparse


def parse(uri: str) -> tuple[str, str]:
    u = urlparse(uri)
    if u.scheme != "s3":
        raise ValueError(f"not an s3:// uri: {uri}")
    return u.netloc, u.path.lstrip("/")


def _env(bucket: str, name: str) -> str | None:
    tag = re.sub(r"[^A-Za-z0-9]", "_", bucket).upper()
    return os.environ.get(f"S3_{tag}_{name}") or os.environ.get(f"S3_{name}")


@lru_cache(maxsize=None)
def client(bucket: str):
    import boto3
    from botocore.config import Config

    ak, sk = _env(bucket, "ACCESS_KEY"), _env(bucket, "SECRET_KEY")
    if not ak or not sk:
        raise RuntimeError(f"no credentials for bucket {bucket!r} (set S3_{bucket.upper()}_ACCESS_KEY/SECRET_KEY)")
    return boto3.client(
        "s3",
        endpoint_url=_env(bucket, "ENDPOINT"),
        aws_access_key_id=ak,
        aws_secret_access_key=sk,
        region_name=_env(bucket, "REGION") or "us-east-1",
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"},
                      retries={"max_attempts": 5, "mode": "standard"}),
    )


def head(uri: str) -> dict:
    b, k = parse(uri)
    h = client(b).head_object(Bucket=b, Key=k)
    return {"etag": h["ETag"].strip('"'), "size": h["ContentLength"],
            "lastModified": h["LastModified"].isoformat(), "metadata": h.get("Metadata", {})}


def fetch(src: str, dest: Path) -> Path:
    """Copy a source (s3:// uri or local path) to ``dest``."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    if src.startswith("s3://"):
        b, k = parse(src)
        client(b).download_file(b, k, str(dest))
    else:
        import shutil
        shutil.copyfile(src, dest)
    return dest


def put(path: Path, uri: str, content_type: str | None = None, metadata: dict | None = None) -> None:
    b, k = parse(uri)
    extra = {}
    if content_type:
        extra["ContentType"] = content_type
    if metadata:
        extra["Metadata"] = {kk: str(v) for kk, v in metadata.items()}
    client(b).upload_file(str(path), b, k, ExtraArgs=extra or None)


def put_bytes(data: bytes, uri: str, content_type: str = "application/json") -> None:
    b, k = parse(uri)
    client(b).put_object(Bucket=b, Key=k, Body=data, ContentType=content_type)


def get_bytes(uri: str) -> bytes:
    b, k = parse(uri)
    return client(b).get_object(Bucket=b, Key=k)["Body"].read()
