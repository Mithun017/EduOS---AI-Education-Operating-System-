import asyncio
import asyncpg

DSN = "postgresql://postgres.fpzfqidqymkhiztoqike:X8!pW4%23DflKH4mJybZE4uKINK7%40kV2%24yN9rD@aws-1-ap-southeast-1.pooler.supabase.com:5432/postgres"

async def main():
    conn = await asyncpg.connect(DSN, ssl="require", timeout=15)
    try:
        ver = await conn.fetchval("SELECT version()")
        exts = await conn.fetch("SELECT extname FROM pg_extension ORDER BY extname")
        print("Connected:", ver)
        print("Extensions:", [r["extname"] for r in exts])
        try:
            await conn.execute("CREATE EXTENSION IF NOT EXISTS vector;")
            print("vector extension ensured.")
        except Exception as exc:
            print("vector extension error:", exc)
    finally:
        await conn.close()

asyncio.run(main())
