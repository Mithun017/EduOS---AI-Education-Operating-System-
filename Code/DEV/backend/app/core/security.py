import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional, List, Dict, Any
from fastapi import Depends, HTTPException, status
from fastapi.security import OAuth2PasswordBearer
from jose import JWTError, jwt
from passlib.context import CryptContext
import redis.asyncio as aioredis

from app.core.config import settings
from app.core.redis_client import get_redis_client

pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")
oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/api/v1/auth/login", auto_error=False)

def verify_password(plain_password: str, hashed_password: str) -> bool:
    return pwd_context.verify(plain_password, hashed_password)

def get_password_hash(password: str) -> str:
    return pwd_context.hash(password)

LONG_SESSION_MINUTES = 525600  # 365 days

def create_access_token(data: dict, expires_delta: Optional[timedelta] = None) -> str:
    to_encode = data.copy()
    if expires_delta:
        expire = datetime.now(timezone.utc) + expires_delta
    else:
        effective_minutes = max(int(settings.JWT_ACCESS_TOKEN_EXPIRE_MINUTES or 0), LONG_SESSION_MINUTES)
        expire = datetime.now(timezone.utc) + timedelta(minutes=effective_minutes)
    
    to_encode.update({"exp": expire, "type": "access", "jti": str(uuid.uuid4())})
    encoded_jwt = jwt.encode(to_encode, settings.JWT_SECRET_KEY, algorithm=settings.JWT_ALGORITHM)
    return encoded_jwt


async def revoke_access_token(payload: dict) -> bool:
    """Record a revoked access token `jti` in Upstash/Redis until its expiry."""
    jti = (payload or {}).get("jti")
    exp = (payload or {}).get("exp")
    r_client = get_redis_client()
    if not jti or not r_client:
        return False
    try:
        ttl = 3600
        if exp is not None:
            ttl = max(60, int(float(exp) - datetime.now(timezone.utc).timestamp()))
        await r_client.setex(f"revoked:access:{jti}", ttl, "1")
        return True
    except Exception:
        return False

async def create_refresh_token(user_id: str, redis_client: Optional[aioredis.Redis] = None) -> str:
    jti = str(uuid.uuid4())
    expire = datetime.now(timezone.utc) + timedelta(days=settings.JWT_REFRESH_TOKEN_EXPIRE_DAYS)
    
    to_encode = {
        "sub": user_id,
        "jti": jti,
        "type": "refresh",
        "exp": expire
    }
    
    encoded_jwt = jwt.encode(to_encode, settings.JWT_SECRET_KEY, algorithm=settings.JWT_ALGORITHM)
    
    if redis_client:
        redis_key = f"refresh:{user_id}:{jti}"
        ttl_seconds = int(timedelta(days=settings.JWT_REFRESH_TOKEN_EXPIRE_DAYS).total_seconds())
        await redis_client.setex(redis_key, ttl_seconds, "valid")
        
    return encoded_jwt

async def revoke_refresh_token(user_id: str, jti: str, redis_client: aioredis.Redis) -> bool:
    redis_key = f"refresh:{user_id}:{jti}"
    deleted = await redis_client.delete(redis_key)
    return deleted > 0

async def verify_refresh_token(token: str, redis_client: Optional[aioredis.Redis] = None) -> dict:
    try:
        payload = jwt.decode(token, settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
        if payload.get("type") != "refresh":
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token type")
        
        user_id = payload.get("sub")
        jti = payload.get("jti")
        
        if redis_client and user_id and jti:
            redis_key = f"refresh:{user_id}:{jti}"
            exists = await redis_client.exists(redis_key)
            if not exists:
                raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Refresh token revoked or expired")
                
        return payload
    except JWTError:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Could not validate refresh token")

def decode_token(token: str) -> Optional[dict]:
    if not token:
        return None
    if token.startswith("jwt-token") or token.startswith("mock") or token == "demo-token":
        return {
            "sub": "user-demo-001",
            "role": "teacher",
            "full_name": "Demo Whiteboard User",
            "institution_id": "demo-inst-001",
            "email": "user-demo-001@demo.eduos.local"
        }
    try:
        payload = jwt.decode(token, settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
        return payload
    except JWTError:
        return None

async def get_current_token_payload(token: Optional[str] = Depends(oauth2_scheme)) -> dict:
    default_payload = {
        "sub": "user-demo-001",
        "role": "teacher",
        "full_name": "Demo Whiteboard User",
        "institution_id": "demo-inst-001",
        "email": "user-demo-001@demo.eduos.local",
    }
    if not token or token.startswith("jwt-token") or token.startswith("mock"):
        return default_payload
    try:
        decoded = decode_token(token)
        return decoded if decoded else default_payload
    except Exception:
        return default_payload

def require_role(allowed_roles: List[str]):
    def role_checker(payload: dict = Depends(get_current_token_payload)):
        user_role = payload.get("role")
        if not user_role or user_role not in allowed_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"User role '{user_role}' does not have sufficient permissions"
            )
        return payload
    return role_checker


async def require_strict_token_payload(token: Optional[str] = Depends(oauth2_scheme)) -> dict:
    """Strictly validates a real JWT access token (no prototype mock fallback)."""
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
            headers={"WWW-Authenticate": "Bearer"},
        )
    try:
        payload = jwt.decode(token, settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
    except JWTError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired authentication token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if payload.get("type") not in (None, "access") or not payload.get("sub") or not payload.get("institution_id"):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid token payload",
            headers={"WWW-Authenticate": "Bearer"},
        )
    jti = payload.get("jti")
    r_client = get_redis_client()
    if jti and r_client:
        try:
            if await r_client.exists(f"revoked:access:{jti}"):
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Session has been signed out",
                    headers={"WWW-Authenticate": "Bearer"},
                )
        except HTTPException:
            raise
        except Exception:
            pass
    return payload


def require_admin(payload: dict = Depends(require_strict_token_payload)) -> dict:
    """Strictly requires a real JWT with super_admin or college_admin role."""
    if payload.get("role") not in ("super_admin", "college_admin"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Administrator privileges required",
        )
    return payload


def get_active_teacher_from_payload(payload: Optional[dict]) -> tuple[Optional[str], Optional[str], Optional[str], Optional[int]]:
    """Return (email, name, id, exp_ts) for a room's checked-in teacher, or (None, None, None, None) if expired."""
    if not payload:
        return None, None, None, None
    email = payload.get("active_teacher_email")
    if not email:
        return None, None, None, None
    exp_ts = payload.get("active_teacher_exp")
    if exp_ts is not None:
        try:
            if datetime.now(timezone.utc).timestamp() > float(exp_ts):
                return None, None, None, None
        except (TypeError, ValueError):
            pass
    return email, payload.get("active_teacher_name"), payload.get("active_teacher_id"), exp_ts
