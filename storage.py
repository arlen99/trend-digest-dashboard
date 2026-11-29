#!/usr/bin/env python3
"""
Cloudflare R2 storage for the dashboard, over its S3 API. Pure stdlib: the SigV4
signing is the same as Geolocator's swipe-file/lib/r2.py, which runs against real
R2. dashboard/lib/r2.js is the Node twin used by the Vercel functions.

Two buckets:
  MEDIA    public  — videos/<platform>_<code>.mp4, audio/<id>.m4a, played straight
                     from R2_PUBLIC_BASE
  PRIVATE  no public access — state/, links/, account-adds/

Env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_MEDIA_BUCKET,
     R2_PRIVATE_BUCKET, R2_PUBLIC_BASE. (R2_ENDPOINT overrides the API host; tests only.)
"""
import datetime as _dt
import hashlib
import hmac
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

MEDIA = "R2_MEDIA_BUCKET"
PRIVATE = "R2_PRIVATE_BUCKET"
NEED = ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", MEDIA, PRIVATE, "R2_PUBLIC_BASE")
LEGACY_HOST = ".public.blob.vercel-storage.com"   # Vercel Blob, until those files are copied over


def missing():
    return [k for k in NEED if not os.environ.get(k)]


def configured():
    return not missing()


def public_url(key):
    return f"{os.environ['R2_PUBLIC_BASE'].rstrip('/')}/{urllib.parse.quote(key)}"


def media_key(url):
    """The R2 media key a URL points at, or "" if it isn't on our R2."""
    base = (os.environ.get("R2_PUBLIC_BASE") or "").rstrip("/")
    return urllib.parse.unquote(url[len(base) + 1:]) if base and (url or "").startswith(base + "/") else ""


def any_media_key(url):
    """Like media_key, but also understands old Vercel Blob URLs."""
    u = urllib.parse.urlparse(url or "")
    return media_key(url) or (urllib.parse.unquote(u.path.lstrip("/")) if u.netloc.endswith(LEGACY_HOST) else "")


def sign(method, bucket, key, *, query=None, payload=b"", headers=None, now=None):
    """(url, signed headers) for one S3 request. `bucket` is the bucket's name."""
    endpoint = os.environ.get("R2_ENDPOINT") or f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
    now = now or _dt.datetime.now(_dt.timezone.utc)
    amzdate, datestamp = now.strftime("%Y%m%dT%H%M%SZ"), now.strftime("%Y%m%d")
    canon_uri = "/" + bucket + "/" + urllib.parse.quote(key, safe="/~")
    canon_qs = "&".join(f"{urllib.parse.quote(k, safe='~')}={urllib.parse.quote(v, safe='~')}"
                        for k, v in sorted((query or {}).items()))
    payload_hash = hashlib.sha256(payload).hexdigest()
    hdrs = {"host": urllib.parse.urlparse(endpoint).netloc, "x-amz-content-sha256": payload_hash, "x-amz-date": amzdate}
    hdrs.update({k.lower(): v for k, v in (headers or {}).items()})
    signed = ";".join(sorted(hdrs))
    canon = "\n".join([method, canon_uri, canon_qs, "".join(f"{k}:{hdrs[k]}\n" for k in sorted(hdrs)), signed, payload_hash])
    scope = f"{datestamp}/auto/s3/aws4_request"
    to_sign = "\n".join(["AWS4-HMAC-SHA256", amzdate, scope, hashlib.sha256(canon.encode()).hexdigest()])
    k = ("AWS4" + os.environ["R2_SECRET_ACCESS_KEY"]).encode()
    for part in (datestamp, "auto", "s3", "aws4_request"):
        k = hmac.new(k, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(k, to_sign.encode(), hashlib.sha256).hexdigest()
    hdrs["Authorization"] = (f"AWS4-HMAC-SHA256 Credential={os.environ['R2_ACCESS_KEY_ID']}/{scope}, "
                             f"SignedHeaders={signed}, Signature={signature}")
    return endpoint.rstrip("/") + canon_uri + (f"?{canon_qs}" if canon_qs else ""), hdrs


def _request(method, bucket, key="", *, query=None, data=b"", content_type=None, timeout=60, tries=3):
    for attempt in range(tries):
        url, hdrs = sign(method, os.environ[bucket], key, query=query, payload=data,
                         headers={"content-type": content_type} if content_type else None)
        try:
            req = urllib.request.Request(url, data=data if method == "PUT" else None, method=method, headers=hdrs)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code not in (408, 429, 500, 502, 503, 504) or attempt == tries - 1:
                e.body = e.read().decode(errors="replace")[:300]
                raise
        except OSError:
            if attempt == tries - 1:
                raise
        time.sleep(1.5 * (attempt + 1))


def put(bucket, key, data, content_type):
    """Upload; returns the public URL for media, "" for private objects."""
    _request("PUT", bucket, key, data=data, content_type=content_type, timeout=300)
    return public_url(key) if bucket == MEDIA else ""


def get(bucket, key):
    """Object bytes, or None if that key doesn't exist. Every other failure
    raises — "couldn't read" must never look like "nothing there"."""
    try:
        return _request("GET", bucket, key)
    except urllib.error.HTTPError as e:
        if e.code == 404 and "NoSuchKey" in e.body:
            return None
        raise


def listing(bucket, prefix=""):
    """[{"key", "size"}] for everything under a prefix."""
    out, token = [], None
    while True:
        query = {"list-type": "2", "prefix": prefix, "max-keys": "1000"}
        if token:
            query["continuation-token"] = token
        root = ET.fromstring(_request("GET", bucket, query=query))
        tag = lambda name: root.tag[:root.tag.index("}") + 1] + name if "}" in root.tag else name
        out += [{"key": c.findtext(tag("Key")), "size": int(c.findtext(tag("Size")))} for c in root.findall(tag("Contents"))]
        token = root.findtext(tag("NextContinuationToken"))
        if root.findtext(tag("IsTruncated")) != "true" or not token:
            return out


def delete(bucket, keys):
    for key in keys:
        if key:
            _request("DELETE", bucket, key)
