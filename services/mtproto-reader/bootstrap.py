"""Operator-only login, run interactively on the reader host before starting it."""
import asyncio
import getpass
import os
import re

from telethon import errors

from reader import make_client, telegram_config


async def bootstrap():
    os.umask(0o077)
    data, api_id, api_hash = telegram_config()
    client = make_client(data / 'telegram.session', api_id, api_hash)
    try:
        await client.connect()
        if not await client.is_user_authorized():
            phone = input('Dedicated account phone (international format): ').strip()
            if not re.fullmatch(r'\+[1-9][0-9]{6,14}', phone):
                raise ValueError('invalid phone')
            try:
                sent = await client.send_code_request(phone)
            except (errors.PhoneMigrateError, errors.NetworkMigrateError):
                # The first RPC was redirected; Telethon has saved its new DC.
                sent = await client.send_code_request(phone)
            code = getpass.getpass('Telegram one-time code: ').strip()
            try:
                await client.sign_in(phone=phone, code=code, phone_code_hash=sent.phone_code_hash)
            except errors.SessionPasswordNeededError:
                await client.sign_in(password=getpass.getpass('Telegram two-step password: '))
        me = await client.get_me()
        if not me or getattr(me, 'bot', True):
            raise ValueError('expected dedicated Telegram user account')
        print('Reader session verified and saved on this host.')
    finally:
        await client.disconnect()


if __name__ == '__main__':
    try:
        asyncio.run(bootstrap())
    except Exception as error:
        print(f'Login stopped ({type(error).__name__}). Review the account before trying again.')
        raise SystemExit(1) from None
