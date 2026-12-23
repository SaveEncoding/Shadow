import asyncio
import json
import struct
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

from aiohttp.test_utils import TestClient, TestServer
from telethon import types

from reader import Cooldown, File, Item, ReadError, TelegramReader, create_app, largest, items_from_json

TOKEN = 'fixture_' + 'a' * 45
PHOTO = b'\xff\xd8\xfffixture\x00\x81\xff'


class StubReader:
    def __init__(self):
        self.read = AsyncMock(return_value=[File(7, PHOTO, 'jpg', 2560, 1567)])
        self.stop = AsyncMock()


class ReaderTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.reader = StubReader()
        app = create_app(self.reader, TOKEN, {'source_chan'})
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.auth = {'Authorization': f'Bearer {TOKEN}'}
        self.post = {'username': 'source_chan', 'items': [{'id': 7, 'kind': 'photo'}]}

    async def test_auth_and_allowlist_before_reader(self):
        self.assertEqual((await self.client.post('/v1/media', json=self.post)).status, 401)
        self.assertEqual((await self.client.post('/v1/media', headers=self.auth, json={**self.post, 'username': 'other_chan'})).status, 403)
        self.assertEqual((await self.client.post('/v1/media', headers=self.auth, json={'username': 'source_chan', 'items': [{'id': True, 'kind': 'photo'}]})).status, 400)
        self.reader.read.assert_not_awaited()

    async def test_wire_manifest_and_unmodified_bytes(self):
        res = await self.client.post('/v1/media', headers=self.auth, json=self.post)
        self.assertEqual(res.status, 200)
        self.assertEqual(res.headers['Cache-Control'], 'no-store')
        data = await res.read()
        size, = struct.unpack('>I', data[:4])
        meta = json.loads(data[4:4+size])
        self.assertEqual(meta, {'username':'source_chan','ids':[7], 'assets':[{'id':7,'length':len(PHOTO),'extension':'jpg','width':2560,'height':1567}]})
        self.assertEqual(data[4+size:], PHOTO)
        self.reader.read.assert_awaited_once_with('source_chan', [Item(7,'photo')])

    async def test_protected_and_flood_failure_have_no_payload(self):
        for status, wait in [(451,0),(429,275),(424,0)]:
            self.reader.read.side_effect = ReadError(status, wait)
            res = await self.client.post('/v1/media', headers=self.auth, json=self.post)
            self.assertEqual(res.status, status)
            self.assertEqual(await res.read(), b'')
            self.assertEqual(res.headers.get('Retry-After'), str(wait) if wait else None)

    async def test_http_rejects_second_batch_while_one_is_in_flight(self):
        entered, release = asyncio.Event(), asyncio.Event()

        async def blocking_read(*_args):
            entered.set()
            await release.wait()
            return [File(7, PHOTO, 'jpg')]

        self.reader.read.side_effect = blocking_read
        active = asyncio.create_task(self.client.post('/v1/media', headers=self.auth, json=self.post))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            busy = await self.client.post('/v1/media', headers=self.auth, json=self.post)
            self.assertEqual((busy.status, busy.headers['Retry-After']), (429, '2'))
            self.reader.read.assert_awaited_once()
        finally:
            release.set()
            self.assertEqual((await asyncio.wait_for(active, 2)).status, 200)

    async def test_concurrency_busy_and_restart_preserves_flood_cooldown(self):
        with tempfile.TemporaryDirectory() as d:
            r = TelegramReader(Path(d), 1, 'not-used')
            async with r.lock:
                with self.assertRaises(ReadError) as busy:
                    await r.read('source_chan', [Item(7,'photo')])
                self.assertEqual(busy.exception.status, 429)
            r.cooldown.wait(310)
            fresh = TelegramReader(Path(d), 1, 'not-used')
            with self.assertRaises(ReadError) as limited:
                await fresh.read('source_chan', [Item(7,'photo')])
            self.assertEqual(limited.exception.status, 429)
            self.assertGreaterEqual(limited.exception.wait, 309)
            self.assertIsNone(fresh.client)

    async def test_protected_messages_stop_before_download(self):
        with tempfile.TemporaryDirectory() as d:
            r = TelegramReader(Path(d), 1, 'not-used')
            r.client = StubTelegram(protected=True)
            with self.assertRaises(ReadError) as err:
                await r.read('source_chan', [Item(7,'photo')])
            self.assertEqual(err.exception.status, 451)
            self.assertEqual(r.client.downloaded, 0)

    async def test_largest_photo_from_exact_message_changes_no_bytes(self):
        with tempfile.TemporaryDirectory() as d:
            r = TelegramReader(Path(d), 1, 'not-used')
            r.client = StubTelegram(protected=False)
            files = await r.read('source_chan', [Item(7,'photo')])
            self.assertEqual(files, [File(7, PHOTO, 'jpg', 2560, 1567)])
            self.assertEqual(r.client.downloaded, 1)


class StubTelegram:
    def __init__(self, protected):
        self.protected = protected
        self.calls = 0
        self.downloaded = 0

    def is_connected(self):
        return True

    async def __call__(self, request):
        self.calls += 1
        if self.calls == 1:
            p = types.Channel(id=1, title='fixture', date=None, photo=types.ChatPhotoEmpty(), broadcast=True,
                              username='source_chan', access_hash=11)
            return SimpleNamespace(peer=types.PeerChannel(1), chats=[p])
        self.assert_request(request)
        photo = types.Photo(id=123, access_hash=456, file_reference=b'fixture', date=None,
                            sizes=[types.PhotoSize('x',800,489,12),types.PhotoSizeProgressive('w',2560,1567,[3,len(PHOTO)])], dc_id=4)
        msg = types.Message(id=7, peer_id=types.PeerChannel(1), date=None, message='',
                            media=types.MessageMediaPhoto(photo=photo), noforwards=self.protected)
        return SimpleNamespace(messages=[msg])

    def assert_request(self, request):
        assert [i.id for i in request.id] == [7]
        assert request.channel.channel_id == 1

    async def iter_download(self, location, **kwargs):
        self.downloaded += 1
        assert location.thumb_size == 'w'
        assert kwargs['file_size'] == len(PHOTO)
        yield PHOTO[:4]
        yield PHOTO[4:]


class PureTests(unittest.TestCase):
    def test_pick_progressive_by_dimensions(self):
        photo = SimpleNamespace(sizes=[types.PhotoSize('x',800,489,999), types.PhotoSizeProgressive('w',2560,1567,[80,300]), types.PhotoSize('m',320,196,100)])
        size, length = largest(photo)
        self.assertEqual((size.type,length), ('w',300))

    def test_reject_duplicate_and_mixed_text(self):
        for parts in [[{'id': 2,'kind':'photo'}] * 2, [{'id': 2,'kind':'text'},{'id':3,'kind':'photo'}]]:
            with self.assertRaises(ReadError):
                items_from_json({'username':'source_chan','items':parts})

    def test_cooldown_does_not_shorten(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'guard.sqlite'
            Cooldown(p).wait(60)
            self.assertGreaterEqual(Cooldown(p).wait(1), 59)
