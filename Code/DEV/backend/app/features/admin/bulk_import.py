import csv
import io
import json
import re
from typing import List, Dict, Any, Tuple
from fastapi import HTTPException
import openpyxl

EMAIL_REGEX = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

NAME_HEADER_ALIASES = {"name", "full_name", "fullname", "student_name", "student", "user_name", "username"}
EMAIL_HEADER_ALIASES = {"email", "mail", "e-mail", "email_address", "emailaddress", "student_email"}
PASS_HEADER_ALIASES = {"password", "temp_password", "temppassword", "temporary_password", "pass", "pwd"}
ROLE_HEADER_ALIASES = {"role", "user_role", "account_type"}
TAG_HEADER_ALIASES = {"tag", "label", "category", "group", "user_tag"}

ALLOWED_IMPORT_ROLES = {"student", "teacher", "hod"}


def _clean_cell(val: Any) -> str:
    if val is None:
        return ""
    return str(val).strip()


def _normalize_header(h: str) -> str:
    return re.sub(r"[\s\-]+", "_", h.strip().lower())


def _extract_row_from_cells(
    cells: List[str],
    col_map: Dict[str, int] | None = None,
) -> Dict[str, Any] | None:
    cleaned = [_clean_cell(c) for c in cells]
    if not any(cleaned):
        return None

    email = ""
    full_name = ""
    temp_password = ""
    role = "student"
    tag = ""

    if col_map:
        if "email" in col_map and col_map["email"] < len(cleaned):
            email = cleaned[col_map["email"]].lower()
        if "name" in col_map and col_map["name"] < len(cleaned):
            full_name = cleaned[col_map["name"]]
        if "password" in col_map and col_map["password"] < len(cleaned):
            temp_password = cleaned[col_map["password"]]
        if "role" in col_map and col_map["role"] < len(cleaned):
            cand_role = cleaned[col_map["role"]].lower()
            if cand_role in ALLOWED_IMPORT_ROLES:
                role = cand_role
        if "tag" in col_map and col_map["tag"] < len(cleaned):
            tag = cleaned[col_map["tag"]][:64]
    else:
        for val in cleaned:
            if not email and EMAIL_REGEX.match(val):
                email = val.lower()
            elif val.lower() in ALLOWED_IMPORT_ROLES and role == "student" and not full_name:
                role = val.lower()
            elif not full_name and val and not EMAIL_REGEX.match(val):
                full_name = val
            elif full_name and email and not temp_password and val and val.lower() not in ALLOWED_IMPORT_ROLES:
                temp_password = val

    if not email:
        return None

    if not full_name:
        local = email.split("@")[0]
        full_name = re.sub(r"[._\-]+", " ", local).strip().title() or "Student"

    return {
        "full_name": full_name,
        "email": email,
        "role": role,
        "tag": tag or None,
        "temp_password": temp_password or None,
        "valid_email": bool(EMAIL_REGEX.match(email)),
    }


def _detect_header_map(row_values: List[str]) -> Dict[str, int] | None:
    col_map: Dict[str, int] = {}
    for idx, raw in enumerate(row_values):
        norm = _normalize_header(raw)
        if norm in NAME_HEADER_ALIASES and "name" not in col_map:
            col_map["name"] = idx
        elif norm in EMAIL_HEADER_ALIASES and "email" not in col_map:
            col_map["email"] = idx
        elif norm in PASS_HEADER_ALIASES and "password" not in col_map:
            col_map["password"] = idx
        elif norm in ROLE_HEADER_ALIASES and "role" not in col_map:
            col_map["role"] = idx
        elif norm in TAG_HEADER_ALIASES and "tag" not in col_map:
            col_map["tag"] = idx
    return col_map if "email" in col_map else None


def _parse_rows_matrix(matrix: List[List[str]]) -> Tuple[List[Dict[str, Any]], List[str]]:
    warnings: List[str] = []
    parsed: List[Dict[str, Any]] = []
    seen_emails: set[str] = set()

    if not matrix:
        return parsed, ["File contains no rows."]

    first_non_empty_idx = 0
    while first_non_empty_idx < len(matrix) and not any(_clean_cell(c) for c in matrix[first_non_empty_idx]):
        first_non_empty_idx += 1

    if first_non_empty_idx >= len(matrix):
        return parsed, ["No student rows detected."]

    header_row = [_clean_cell(c) for c in matrix[first_non_empty_idx]]
    col_map = _detect_header_map(header_row)
    start_idx = first_non_empty_idx + 1 if col_map else first_non_empty_idx

    for row_num, raw_row in enumerate(matrix[start_idx:], start=start_idx + 1):
        cells = [_clean_cell(c) for c in raw_row]
        if not any(cells):
            continue
        item = _extract_row_from_cells(cells, col_map=col_map)
        if not item:
            warnings.append(f"Row {row_num}: skipped (no valid email address found).")
            continue
        if not item["valid_email"]:
            warnings.append(f"Row {row_num}: invalid email '{item['email']}'.")
            continue
        if item["email"] in seen_emails:
            warnings.append(f"Row {row_num}: duplicate email '{item['email']}' skipped.")
            continue
        seen_emails.add(item["email"])
        parsed.append({
            "full_name": item["full_name"],
            "email": item["email"],
            "role": item["role"],
            "tag": item.get("tag"),
            "temp_password": item["temp_password"],
        })

    return parsed, warnings


def parse_uploaded_students_file(filename: str, content: bytes) -> Dict[str, Any]:
    """Parse student rows from Excel (.xlsx/.xlsm), CSV, TSV, JSON, or TXT."""
    if len(content) > 10 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Import file exceeds 10MB limit.")

    ext = (filename.rsplit(".", 1)[-1] if "." in filename else "").lower()

    if ext in ("xlsx", "xlsm"):
        try:
            wb = openpyxl.load_workbook(io.BytesIO(content), read_only=True, data_only=True)
            ws = wb.active
            matrix = [[_clean_cell(cell) for cell in row] for row in ws.iter_rows(values_only=True)]
            wb.close()
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Could not read Excel workbook: {e}")
        rows, warnings = _parse_rows_matrix(matrix)
        return {"detected_format": "excel", "rows": rows, "warnings": warnings}

    if ext == "json":
        try:
            data = json.loads(content.decode("utf-8-sig"))
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Invalid JSON file: {e}")
        if isinstance(data, dict) and isinstance(data.get("students"), list):
            data = data["students"]
        if not isinstance(data, list):
            raise HTTPException(status_code=400, detail="JSON must be an array of {full_name, email} objects.")

        rows: List[Dict[str, Any]] = []
        warnings: List[str] = []
        seen: set[str] = set()
        for idx, entry in enumerate(data, start=1):
            if not isinstance(entry, dict):
                warnings.append(f"Entry {idx}: skipped (not an object).")
                continue
            email = _clean_cell(entry.get("email") or entry.get("mail")).lower()
            name = _clean_cell(entry.get("full_name") or entry.get("name") or entry.get("student_name"))
            pw = _clean_cell(entry.get("temp_password") or entry.get("password")) or None
            tag = _clean_cell(entry.get("tag") or entry.get("label"))[:64] or None
            role = _clean_cell(entry.get("role")).lower() or "student"
            if role not in ALLOWED_IMPORT_ROLES:
                role = "student"
            if not EMAIL_REGEX.match(email):
                warnings.append(f"Entry {idx}: invalid or missing email.")
                continue
            if email in seen:
                warnings.append(f"Entry {idx}: duplicate email '{email}' skipped.")
                continue
            seen.add(email)
            if not name:
                name = re.sub(r"[._\-]+", " ", email.split("@")[0]).strip().title() or "Student"
            rows.append({"full_name": name, "email": email, "role": role, "tag": tag, "temp_password": pw})
        return {"detected_format": "json", "rows": rows, "warnings": warnings}

    # CSV / TSV / TXT
    try:
        text = content.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = content.decode("latin-1", errors="ignore")

    sample = text[:2048]
    delimiter = "\t" if (ext == "tsv" or ("\t" in sample and "," not in sample)) else ","
    if delimiter == "," and ";" in sample and "," not in sample:
        delimiter = ";"

    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    matrix = [row for row in reader]
    rows, warnings = _parse_rows_matrix(matrix)
    return {"detected_format": ext or "csv", "rows": rows, "warnings": warnings}


def generate_student_template_xlsx() -> bytes:
    """Create a clean Excel (.xlsx) import template for student provisioning."""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Students"

    ws.append(["Full Name", "Email", "Role", "Temporary Password (Optional)"])
    ws.append(["Maya Lin", "maya.lin@college.edu", "student", ""])
    ws.append(["Rohan Patel", "rohan.patel@college.edu", "student", "Welcome@2026"])

    ws.column_dimensions["A"].width = 24
    ws.column_dimensions["B"].width = 32
    ws.column_dimensions["C"].width = 14
    ws.column_dimensions["D"].width = 30

    buf = io.BytesIO()
    wb.save(buf)
    wb.close()
    return buf.getvalue()
