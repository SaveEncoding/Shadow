"""Single-replica, read-only Telegram media reader. The Worker is the only caller."""
import asyncio
import hmac
import json
import logging
import math
import os
import re
import sqlite3
import struct
import time
from dataclasses import dataclass
from pathlib import Path

from aiohttp import web
from telethon import TelegramClient, errors, functions, types

MEDIA_TYPE = 'application/vnd.shadow.media.v1'
USERNAME = re.compile(r'[a-z][a-z0-9_]{3,31}\Z')
TOKEN = re.compile(r'[A-Za-z0-9_-]{43,256}\Z')
MAX_TOTAL = 20 * 1024 * 1024
MAX_PHOTO = 10 * 1024 * 1024
TIMEOUT = 15
STREAM_TIMEOUT = 10
MIME = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4'}


class ReadError(Exception):
    def __init__(self, status, wait=0):
        self.status = status
        self.wait = wait


@dataclass(frozen=True)
class Item:
    id: int
    kind: str


@dataclass(frozen=True)
class File:
    id: int
    data: bytes
    extension: str
    width: int | None = None
    height: int | None = None


@dataclass(frozen=True)
class Spec:
    id: int
    location: object
    dc: int
    length: int
    extension: str
    width: int | None = None
    height: int | None = None


def items_from_json(payload):
    if not isinstance(payload, dict) or set(payload) != {'username', 'items'}:
        raise ReadError(400)
    user, raw = payload['username'], payload['items']
    if not isinstance(user, str) or not USERNAME.fullmatch(user) or not isinstance(raw, list) or not 1 <= len(raw) <= 10:
        raise ReadError(400)
    seen, items = set(), []
    for entry in raw:
        if not isinstance(entry, dict) or set(entry) != {'id', 'kind'}:
            raise ReadError(400)
        mid, kind = entry['id'], entry['kind']
        if type(mid) is not int or not 1 <= mid <= 0x7fffffff or mid in seen or kind not in ('photo', 'video', 'text') or (kind == 'text' and len(raw) != 1):
            raise ReadError(400)
        seen.add(mid)
        items.append(Item(mid, kind))
    return user, items


class Cooldown:
    def __init__(self, path):
        self.path = path
        with sqlite3.connect(path) as con:
            con.execute('CREATE TABLE IF NOT EXISTS global_cooldown (key INTEGER PRIMARY KEY CHECK(key=1), until REAL NOT NULL)')

    def remaining(self):
        with sqlite3.connect(self.path) as con:
            row = con.execute('SELECT until FROM global_cooldown WHERE key=1').fetchone()
            return max(0, math.ceil(row[0] - time.time())) if row else 0

    def wait(self, seconds):
        with sqlite3.connect(self.path) as con:
            con.execute('INSERT INTO global_cooldown VALUES (1, ?) ON CONFLICT(key) DO UPDATE SET until=max(until, excluded.until)', (time.time() + max(1, int(seconds)),))
        return self.remaining()


def largest(photo):
    candidates = []
    for size in photo.sizes:
        if isinstance(size, types.PhotoSizeProgressive):
            length = max(size.sizes, default=0)
        elif isinstance(size, types.PhotoSize):
            length = size.size
        else:
            continue
        if size.w > 0 and size.h > 0 and length > 0:
            candidates.append((size.w * size.h, length, size))
    if not candidates:
        raise ReadError(409)
    _, length, size = max(candidates, key=lambda a: a[:2])
    return size, length


def media_spec(item, message):
    media = message.media
    if item.kind == 'text':
        if media and not isinstance(media, (types.MessageMediaEmpty, types.MessageMediaWebPage)):
            raise ReadError(409)
        return None
    if item.kind == 'photo' and isinstance(media, types.MessageMediaPhoto) and isinstance(media.photo, types.Photo):
        photo = media.photo
        size, length = largest(photo)
        location = types.InputPhotoFileLocation(id=photo.id, access_hash=photo.access_hash, file_reference=photo.file_reference, thumb_size=size.type)
        return Spec(item.id, location, photo.dc_id, length, 'jpg', size.w, size.h)
    if isinstance(media, types.MessageMediaDocument) and isinstance(media.document, types.Document):
        doc = media.document
        ext = MIME.get(doc.mime_type)
        if not ext or (ext == 'mp4') != (item.kind == 'video') or doc.size < 1:
            raise ReadError(409)
        dims = next((a for a in doc.attributes if isinstance(a, types.DocumentAttributeImageSize)), None)
        location = types.InputDocumentFileLocation(id=doc.id, access_hash=doc.access_hash, file_reference=doc.file_reference, thumb_size='')
        return Spec(item.id, location, doc.dc_id, doc.size, ext, getattr(dims, 'w', None), getattr(dims, 'h', None))
    raise ReadError(409)


def matches_type(data, ext):
    return {
        'jpg': data.startswith(b'\xff\xd8\xff'),
        'png': data.startswith(b'\x89PNG\r\n\x1a\n'),
        'webp': data.startswith(b'RIFF') and data[8:12] == b'WEBP',
        'mp4': data[4:8] == b'ftyp',
    }.get(ext, False)


class TelegramReader:
    def __init__(self, data, api_id, api_hash):
        self.session_path = data / 'telegram.session'
        self.api_id, self.api_hash = api_id, api_hash
        self.client = None
        self.lock = asyncio.Lock()
        self.cooldown = Cooldown(data / 'cooldown.sqlite')

    async def stop(self):
        if self.client is not None:
            await self.client.disconnect()
            self.client = None

    async def read(self, username, items):
        if self.lock.locked():
            raise ReadError(429, 2)
        async with self.lock:
            if (wait := self.cooldown.remaining()) > 0:
                raise ReadError(429, wait)
            try:
                return await asyncio.wait_for(self._read(username, items), TIMEOUT)
            except errors.FloodError as exc:
                seconds = getattr(exc, 'seconds', None)
                raise ReadError(429, self.cooldown.wait(seconds if isinstance(seconds, int) and seconds > 0 else 300)) from None
            except (errors.UnauthorizedError, errors.AuthKeyError):
                await self.stop()
                raise ReadError(424) from None
            except (errors.BadRequestError, errors.ForbiddenError, errors.InvalidDCError):
                raise ReadError(404) from None
            except (asyncio.TimeoutError, TimeoutError, ConnectionError, OSError):
                await self.stop()
                raise ReadError(503) from None

    async def _read(self, username, items):
        if self.client is None:
            if not self.session_path.is_file():
                raise ReadError(424)
            self.client = make_client(self.session_path, self.api_id, self.api_hash)
        client = self.client
        if not client.is_connected():
            await client.connect()
            if not await client.is_user_authorized():
                await self.stop()
                raise ReadError(424)
        resolved = await client(functions.contacts.ResolveUsernameRequest(username))
        peer = resolved.peer
        if not isinstance(peer, types.PeerChannel):
            raise ReadError(404)
        channel = next((c for c in resolved.chats if isinstance(c, types.Channel) and c.id == peer.channel_id), None)
        if not channel or not channel.broadcast or (channel.username or '').lower() != username or not channel.access_hash or channel.restricted:
            raise ReadError(404)
        if channel.noforwards:
            raise ReadError(451)
        response = await client(functions.channels.GetMessagesRequest(
            channel=types.InputChannel(channel.id,channel.access_hash), id=[types.InputMessageID(item.id) for item in items],
        ))
        by_id = {m.id: m for m in getattr(response, 'messages', ()) if isinstance(m, types.Message) and isinstance(m.peer_id, types.PeerChannel) and m.peer_id.channel_id == channel.id}
        if any(i.id not in by_id for i in items):
            raise ReadError(404)
        messages = [by_id[i.id] for i in items]
        if any(m.noforwards or getattr(m, 'ttl_period', None) or getattr(m.media, 'ttl_seconds', None) for m in messages):
            raise ReadError(451)
        groups = {m.grouped_id for m in messages}
        if len(messages) > 1 and (len(groups) != 1 or None in groups) or len(messages) == 1 and groups != {None}:
            raise ReadError(409)
        specs = [s for i, m in zip(items, messages) if (s := media_spec(i,m)) is not None]
        if sum(s.length for s in specs) > MAX_TOTAL or any(s.extension != 'mp4' and s.length > MAX_PHOTO for s in specs):
            raise ReadError(413)
        files = []
        for s in specs:
            data = bytearray()
            async for chunk in client.iter_download(s.location, dc_id=s.dc, request_size=256 * 1024, file_size=s.length):
                if len(data) + len(chunk) > s.length:
                    raise ReadError(409)
                data.extend(chunk)
            if len(data) != s.length or not matches_type(data, s.extension):
                raise ReadError(409)
            files.append(File(s.id, bytes(data), s.extension, s.width, s.height))
        return files


def make_client(path, api_id, api_hash):
    log = logging.getLogger('shadow.reader.telegram')
    log.handlers[:] = [logging.NullHandler()]
    log.propagate = False
    log.setLevel(logging.CRITICAL + 1)
    client = TelegramClient(str(path), api_id, api_hash, base_logger=log, request_retries=0, connection_retries=1, auto_reconnect=False,
                            flood_sleep_threshold=0, receive_updates=False, catch_up=False, timeout=6,
                            raise_last_call_error=True, device_model='Shadow public channel reader')
    client.session.save_entities = False
    return client


def frame(username, items, files):
    manifest = json.dumps({'username': username, 'ids': [i.id for i in items], 'assets': [
        {'id': f.id, 'length': len(f.data), 'extension': f.extension, 'width': f.width, 'height': f.height} for f in files
    ]}, separators=(',', ':')).encode('utf-8')
    return struct.pack('>I', len(manifest)) + manifest, [f.data for f in files]


def create_app(reader, token, allowed):
    if not TOKEN.fullmatch(token) or not allowed or any(not USERNAME.fullmatch(u) for u in allowed):
        raise ValueError('Invalid reader configuration')
    app = web.Application(client_max_size=4096)
    slot = asyncio.Lock()

    async def health(_request):
        return web.Response(text='ok', headers={'Cache-Control': 'no-store'})

    async def media(request):
        sent = request.headers.get('Authorization', '')
        if not hmac.compare_digest(sent.encode(), ('Bearer ' + token).encode()):
            return web.Response(status=401, headers={'Cache-Control': 'no-store'})
        try:
            if request.content_type != 'application/json':
                raise ReadError(400)
            username, items = items_from_json(await request.json())
            if username not in allowed:
                raise ReadError(403)
            if slot.locked():
                raise ReadError(429, 2)
            async with slot:
                files = await reader.read(username, items)
                head, chunks = frame(username, items, files)
                return await write_media(request, head, chunks)
        except ReadError as exc:
            heads = {'Cache-Control': 'no-store'}
            if exc.status == 429:
                heads['Retry-After'] = str(exc.wait)
            return web.Response(status=exc.status, headers=heads)
        except (ValueError, TypeError, web.HTTPBadRequest):
            return web.Response(status=400, headers={'Cache-Control': 'no-store'})
        except web.HTTPRequestEntityTooLarge:
            return web.Response(status=413, headers={'Cache-Control': 'no-store'})
        except Exception:
            # Never expose upstream exceptions, secret values, URLs, phone or session ID.
            return web.Response(status=503, headers={'Cache-Control': 'no-store'})

    async def write_media(request, head, chunks):
        response = web.StreamResponse(headers={'Content-Type': MEDIA_TYPE, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})
        response.content_length = len(head) + sum(len(chunk) for chunk in chunks)
        try:
            await asyncio.wait_for(send_media(response, request, head, chunks), STREAM_TIMEOUT)
        except (TimeoutError, ConnectionError):
            # A partially written response cannot be replaced with an error reply.
            if request.transport is not None:
                request.transport.close()
        return response

    async def send_media(response, request, head, chunks):
        await response.prepare(request)
        await response.write(head)
        for chunk in chunks:
            await response.write(chunk)
        await response.write_eof()

    async def cleanup(_app):
        await reader.stop()

    app.router.add_get('/healthz', health)
    app.router.add_post('/v1/media', media)
    app.on_cleanup.append(cleanup)
    return app


def telegram_config():
    data = Path(os.environ.get('SHADOW_READER_DATA', '/data'))
    data.mkdir(mode=0o700, parents=True, exist_ok=True)
    api_id = int(os.environ['TG_API_ID'])
    api_hash = os.environ['TG_API_HASH'].strip()
    if not 0 < api_id <= 0x7fffffff or not re.fullmatch(r'[a-fA-F0-9]{32}', api_hash):
        raise ValueError('Invalid Telegram API credentials')
    return data, api_id, api_hash


def main():
    os.umask(0o077)
    data, api_id, api_hash = telegram_config()
    allow = {u.strip().lower().removeprefix('@') for u in os.environ.get('SHADOW_READER_SOURCES', '').split(',') if u.strip()}
    app = create_app(TelegramReader(data, api_id, api_hash), os.environ['SHADOW_READER_TOKEN'].strip(), allow)
    web.run_app(app, host='0.0.0.0', port=8080, print=None, access_log=None)


if __name__ == '__main__':
    main()
