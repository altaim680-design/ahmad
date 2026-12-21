"""Independent Render frontend for Masar. No database or user data is stored on Render."""
import asyncio
import os
import re
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from urllib.parse import quote, urlsplit
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, Response, JSONResponse
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parent
UI = ROOT / "masar_ui"
if not UI.exists():
    with zipfile.ZipFile(ROOT/"masar_ui_bundle.zip") as bundle:
        for name in bundle.namelist():
            resolved = (ROOT / name).resolve()
            if not resolved.is_relative_to(UI):
                raise RuntimeError("Unexpected bundle entry")
        bundle.extractall(ROOT)

app = FastAPI(title="مسار للنقل الدولي",docs_url=None,redoc_url=None,openapi_url=None)
MAX_UPLOAD = 26 * 1024 * 1024

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def origin_config():
    origin = os.environ.get("MASAR_API_BASE_URL","").strip().rstrip("/")
    secret = os.environ.get("MASAR_ORIGIN_SECRET","")
    parsed = urlsplit(origin)
    host = parsed.hostname or ""
    loopback = os.environ.get("MASAR_LOCAL_QA") == "1" and host in ("127.0.0.1","localhost")
    if len(secret) < 32 or not host or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment:
        return None
    if not loopback and (parsed.scheme!="https" or host.endswith((".chatgpt.site",".openai.com")) or host in ("chatgpt.site","openai.com","chatgpt.com")):
        return None
    return origin, secret

def unavailable():
    return JSONResponse({"error":"خدمة مسار غير جاهزة حالياً."},status_code=503,headers={"Cache-Control":"no-store"})

async def forward(request: Request,path: str):
    config=origin_config()
    if not config:
        return unavailable()
    if not re.fullmatch(r"[A-Za-z0-9_/-]+",path) or "//" in path:
        return JSONResponse({"error":"المسار غير موجود."},status_code=404)
    origin,secret=config
    target=origin+"/api/"+quote(path,safe="/-_")
    if request.url.query:
        target+="?"+request.url.query
    headers={n:request.headers[n] for n in ("cookie","content-type","accept","user-agent","accept-language") if n in request.headers}
    headers["X-Masar-Origin"]=secret
    payload=None
    if request.method=="POST":
        body=bytearray()
        async for chunk in request.stream():
            if len(body)+len(chunk)>MAX_UPLOAD:
                return JSONResponse({"error":"حجم المرفق أكبر من الحد المسموح."},status_code=413)
            body.extend(chunk)
        payload=bytes(body)
    def fetch():
        upstream=urllib.request.Request(target,data=payload,headers=headers,method=request.method)
        try:
            fetched=urllib.request.build_opener(NoRedirect()).open(upstream,timeout=25)
        except urllib.error.HTTPError as error:
            fetched=error
        with fetched:
            http_status=fetched.status
            if 300<=http_status<400:
                return None
            response_headers={n:fetched.headers[n] for n in ("content-type","content-disposition") if n in fetched.headers}
            response_headers["cache-control"]="no-store"
            response_headers["x-content-type-options"]="nosniff"
            response=Response(fetched.read(MAX_UPLOAD+1),status_code=http_status,headers=response_headers)
            if len(response.body)>MAX_UPLOAD:
                return None
            for cookie in fetched.headers.get_all("set-cookie",[]):
                response.headers.append("set-cookie",re.sub(r";\s*domain=[^;]+","",cookie,flags=re.I))
            return response
    try:
        response=await asyncio.to_thread(fetch)
        return unavailable() if response is None else response
    except (OSError, ValueError):
        return unavailable()

@app.get("/")
async def home():
    return FileResponse(UI/"index.html")

@app.get("/health")
async def health(request: Request):
    return await forward(request,"health")

@app.api_route("/api/{path:path}",methods=["GET","POST"])
async def proxy(request: Request,path: str):
    return await forward(request,path)

app.mount("/assets",StaticFiles(directory=UI/"assets"))
for section in ("admin","shipper","carrier","login","register"):
    app.mount("/"+section,StaticFiles(directory=UI/section,html=True))
