# Vehicle CSV import: extract (column matching + translation) and commit

**Audience:** the backend developer or agent who builds the API.
**Status:** the frontend (`/admin/upload`) is built and calls the two endpoints below. Neither exists yet.
**Contract on the frontend:** `src/lib/api/schema.ts`, section "Vehicle CSV import". Endpoints are in `src/lib/api/endpoints.ts` under `vehicleImports`. The frontend parses every response with zod, so field names, enums and nullability must match exactly.

Everything is **synchronous**: no queue, no background job and no session stored between calls.

---

## 1. Flow

1. **Attach (browser).** The admin attaches a `.csv` or `.tsv` file. The browser checks it and reads it:
   - **Format:** the extension is `.csv`, `.tsv` or `.txt`. `.xlsx` is refused with a "save as CSV UTF-8" hint.
   - **Size:** at most 10 MB, at most 2,000 rows, at most 60 columns, each cell at most 500 characters.
   - **Reading:** decodes the text (UTF-8, else Shift_JIS), splits the rows (quoted cells supported), uses the first row as headers and drops empty rows.
2. **Extract (backend, one call).** The browser sends the headers and rows as JSON to `POST /api/v1/vehicle-imports/extract`. The backend:
   - matches each column to a vehicle database field;
   - translates the Japanese values to English and normalises them (units, dates, value lists);
   - checks every row;
   - returns every row keyed by the **fixed database field names**, with stats.

   The admin never sees the Japanese table or the column matching: translation happens behind the screen.
3. **Verify (browser).** The admin sees one table whose headers are always the same vehicle fields (§3), filled with the translated values.
   - They can edit any cell, set the Japan location for all rows, or untick a row to leave it out.
   - Every edit is re-checked in the browser with the rules in §3.
   - Cells translated from Japanese carry a marker showing the original on hover.
4. **Bulk upload (backend, one call).** The browser sends the included, verified rows to `POST /api/v1/vehicle-imports/commit`, either as drafts or published. The backend checks again, then saves everything in one transaction, or nothing.

```
Browser                                           Backend
check type/size → read file
POST /vehicle-imports/extract {headers, rows}  ─▶  match columns → translate → normalise → check
                                               ◀─  200 {columns, rows (by DB field), stats}
admin verifies / edits / excludes rows
POST /vehicle-imports/commit {publish, rows}   ─▶  check again → create/update vehicles (1 transaction)
                                               ◀─  201 {created, updated, vehicles[]}  or  422 {rows: [{line, errors}]}
```

---

## 2. `POST /api/v1/vehicle-imports/extract`

Bearer token, role `AUTOHUB_ADMIN` (`403` otherwise).

### Request

```json
{
  "fileName": "nps-2026-12.csv",
  "encoding": "UTF-8",
  "delimiter": "comma",
  "headers": ["ロットNo.", "車台番号", "車名", "型式", "グレード", "ドア", "シフト", "色", "燃料", "走行(千km)", "初度登録", "車検", "評価点", "備考", "希望価格(千円)"],
  "rows": [
    { "line": 2, "cells": ["1", "DR17V-290631", "NV100クリッパー", "HBD-DR17V", "DX", "5", "AT", "白", "ガソリン", "84", "2018.11", "抹消", "R CC", "修復歴あり", "230"] }
  ]
}
```

- `encoding`: `UTF-8 | Shift_JIS`. `delimiter`: `comma | tab`. Both are information only: the text is already decoded.
- Excel files: the browser also reads `.xlsx` (first sheet) and sends the same JSON, with `encoding: "UTF-8"`, `delimiter: "comma"` and the `.xlsx` file name. Date cells arrive as `YYYY.MM`. Don't reject a request because `fileName` ends in `.xlsx`.
- `line` is the record number in the file (the header is 1). It identifies the row in every response and in the commit.
- Limits, which the browser already enforces; the server must enforce them too: 1–60 headers, 1–2,000 rows, cells ≤ 500 characters, body ≤ 10 MB. Reply `413` or `422` with a message for the admin when exceeded.
- A row can have fewer cells than `headers`; treat missing cells as empty.
- **Response time:** the browser waits up to **120 s** and shows "Translating and checking your rows…". Target under 30 s for 500 rows. Run the translation batches in parallel and use the cache (§4).

### Response `200`

```json
{
  "columns": [
    { "index": 1, "header": "車台番号", "headerEn": "Chassis No.", "field": "vinChassis", "confidence": 0.95 },
    { "index": 9, "header": "走行(千km)", "headerEn": "Mileage (1,000 km)", "field": "odometerKm", "confidence": 0.95 },
    { "index": 15, "header": "社内コード", "headerEn": "Internal code", "field": null, "confidence": 0 }
  ],
  "rows": [
    {
      "line": 2,
      "mode": "CREATE",
      "existingVehicleId": null,
      "values": {
        "lotNo": "1", "vinChassis": "DR17V-290631", "model": "NV100 Clipper", "modelCode": "HBD-DR17V",
        "grade": "DX", "doors": "5", "transmission": null, "color": "White", "fuelType": "Gasoline",
        "odometerKm": "84000", "firstRegistration": "2018.11", "inspectionExpiry": "Deregistered",
        "auctionCondition": "R CC", "remarks": "Repair history", "carCostJPY": "230000", "japanLocation": null
      },
      "original": { "model": "NV100クリッパー", "color": "白", "fuelType": "ガソリン", "inspectionExpiry": "抹消", "remarks": "修復歴あり", "transmission": "AT", "odometerKm": "84", "carCostJPY": "230" },
      "translated": ["model", "color", "fuelType", "inspectionExpiry", "remarks"],
      "errors": [{ "field": "japanLocation", "message": "Required" }],
      "warnings": [{ "field": "transmission", "message": "\"AT\" isn't a known transmission code. Choose one." }]
    }
  ],
  "stats": {
    "rowCount": 6, "validCount": 0, "issueCount": 6, "newCount": 5, "updateCount": 1,
    "translatedCells": 31,
    "missing": [{ "field": "japanLocation", "count": 6 }, { "field": "transmission", "count": 6 }],
    "unmatchedColumns": ["社内コード"],
    "duplicateChassis": []
  }
}
```

Field rules:

- `columns`: one entry per header, in file order.
  - `field`: the database field it fills, or `null` when not used.
  - `headerEn`: the English header; `null` only when the header is already English.
  - `confidence`: from 0 to 1.
- `rows`: every data row, in file order.
  - `values`: **every** field of §3 as a key, each value a **string** (numbers too: `"84000"`) or `null` when empty. The table shows these as they are, so they must already be in the formats of §3.
  - `original`: the cell as written in the file, for each field whose value was **changed** (translated, converted or re-formatted). The table shows it on hover.
  - `translated`: the fields whose value was translated from Japanese.
  - `errors`: problems that stop the row being uploaded. `field` is a field key, or `null` for a row-level problem such as "Same chassis No. as row 7" or "This chassis is already sold".
  - `warnings`: notes that don't block, e.g. a value guessed or not mappable (`"AT"`), or no photo for this chassis yet.
  - `mode`: `UPDATE` when the chassis number matches an existing vehicle that isn't sold (`existingVehicleId` set), otherwise `CREATE`.
- `stats`: totals for the file as received.
  - `missing`: per field, the rows with no value. List only fields with a count above 0.
  - `unmatchedColumns`: headers (as written in the file) that filled no field.
  - `duplicateChassis`: chassis numbers that appear on more than one row.
  - `translatedCells`: the number of cells translated from Japanese.

  The frontend recalculates the counts live as the admin edits, but uses `translatedCells` and `unmatchedColumns` as given.
- The file's own Japan location: the NPS list has none, so `japanLocation` is usually `null` and the admin sets it for all rows in the UI. If the file has a location column (保管場所, ヤード), match it, and map the value to one of the Settings location charges (§3).

Errors: `400` for a body that doesn't match the schema; `422` when nothing can be used (e.g. no column matches a required field: "None of the columns could be matched to Chassis No., Model, …"). The `message` is shown to the admin as is.

---

## 3. The fixed table: fields, formats and checks

These are the table's headers, in this order. The keys are the vehicle database / `POST /vehicles/batch` field names. The frontend copy is `IMPORT_FIELDS` in `src/app/(main)/(admin)/admin/upload/_components/constants.ts`; change both together. The browser runs these exact checks on every edit, and the backend must run the same ones in `extract` and again in `commit`.

| key | Header | Req. | Format / check | Japanese headers (synonyms) | How to fill it from the file |
|---|---|---|---|---|---|
| `lotNo` | Lot No. | | text ≤ 32 | ロットNo., ロット番号, 出品番号 | trim |
| `vinChassis` | Chassis No. | ✔ | text ≤ 64; unique in the file | 車台番号, シャシーNo., 車体番号 | NFKC (full-width → half-width), upper-case, keep the hyphen. **Never translate.** |
| `model` | Model | ✔ | text ≤ 120 | 車名, モデル | Official English Nissan name: ノート → Note, サクラ → Sakura, NV100クリッパー → NV100 Clipper, セレナ → Serena, デイズ → Dayz. Dictionary first, AI for unknown names. |
| `modelCode` | Model code | | text ≤ 64 | 型式 | NFKC, upper-case. Never translate. |
| `grade` | Grade | ✔ | text ≤ 120 | グレード | Katakana → English trim (ハイウェイスターX → Highway Star X); keep Latin text. |
| `doors` | Doors | | one of `2 3 4 5` | ドア, ドア数 | integer as text |
| `transmission` | Transmission | | one of `FAT DAT CAT 5FMT 5DMT CVT` | シフト, ミッション, 変速機 | Map to a code. If it can't be mapped exactly (plain `AT`), set `null`, put the cell in `original` and add a **warning**. |
| `color` | Colour | ✔ | text ≤ 64 | 色, 車体色, カラー | 白 → White, 黒 → Black, パールホワイト → Pearl White, ライトブルー → Light Blue |
| `fuelType` | Fuel | ✔ | one of `Gasoline Diesel Hybrid Electric` | 燃料 | ガソリン → Gasoline, 軽油/ディーゼル → Diesel, ハイブリッド → Hybrid, 電気/EV → Electric. Initials, any case: G → Gasoline, D → Diesel, H → Hybrid, E → Electric |
| `odometerKm` | Mileage (km) | ✔ | whole number 0–5,000,000 | 走行, 走行距離, 走行(千km) | **Kilometres.** A header with 千km or "(1,000 km)" means ×1,000. |
| `meter` | Meter | | text ≤ 64 | メーター | 交換 → replaced, 改ざん → tampered, 不明 → unknown |
| `firstRegistration` | First registration | ✔ | `YYYY.MM`, year 1990 to this year (`At least 1990.01` / `At most 2026.12`) | 初度登録, 初年度, 年式 | Japanese eras: R4.11 / 令和4年11月 → `2022.11`, H30.03 → `2018.03`. `year` is derived from it at commit. |
| `inspectionExpiry` | Inspection expiry | | `Deregistered` or `YYYY.MM` | 車検, 車検満了 | 抹消 → `Deregistered`; eras as above |
| `welfareVehicle` | Welfare vehicle | | one of `Taxable Non-taxable` | 福祉車両 | 課税 → Taxable, 非課税 → Non-taxable; `null` if not a welfare vehicle |
| `vehicleHistory` | Vehicle history | | one of `General Rental Lease (business use)` | 使用歴, 用途 | レンタカー → Rental, リース → Lease (business use) |
| `auctionCondition` | Auction condition | ✔ | grade + optional condition (`4`, `4 BB`, `3.5 CC`, `R CB`); otherwise `Grade and condition, e.g. 4 BB or 3.5 CC` | 評価点, 評価 | half-width, as written (`4 BB`, `3.5 CC`, `R CB`) |
| `carCostJPY` | Asking price (¥) | ✔ | whole number 1–1,000,000,000 | 希望価格, 価格, 希望価格(千円) | **Yen.** 千円 or "(¥1,000)" in the header means ×1,000. Strip ¥, 円 and commas. |
| `japanLocation` | Japan location |  | one of the Settings `pricing.locationCharges[].location` | 保管場所, ヤード | Optional. Usually not in the file (`null`); the admin can set it. See `vehicle-fields-update-api.md` §2. |
| `remarks` | Remarks | | text ≤ 500, shown to dealers | 備考, コメント | AI translate to plain English |
| `memo` | Memo (internal) | | text ≤ 500, Autohub only | メモ, 社内メモ | AI translate |

`make` is always `Nissan` and is not a column. Error messages use the same short wording as the browser: `Required`, `Whole number`, `YYYY.MM`, `Deregistered or YYYY.MM`, `Choose a value`, `Choose a location`, `At most N characters`, `At least N`, `At most N` (numbers with thousands separators, e.g. `At most 5,000,000`).

---

## 4. How extract works inside

### 4.1 Column matching (schema verification)

For each header, stop at the first hit:

1. **Exact:** normalise the header (NFKC, trim, lower-case, strip spaces and punctuation) and compare it with each field's key and header. Confidence `1.0`.
2. **Synonym:** compare it with the synonym list (the Japanese headers in §3, plus English ones such as VIN, Chassis, Mileage, Price, Colour/Color). Confidence `0.95`. Keep the list in config or the database so it can grow without a release.
3. **AI:** for headers still unmatched, make **one** LLM call per file with:
   - the field list (key, header, format, allowed values);
   - each unmatched header with up to 5 sample values from its column;
   - the fields already taken.

   Ask for JSON only: `[{ index, field | null, confidence, headerEn }]`, and validate it: an unknown field becomes `null`; a field already taken becomes `null`. Treat confidence below `0.6` as no match.

Rules:
- Each field comes from **one** column. When two columns claim it, the higher confidence wins.
- Use the sample values to confirm a match, not only the header. `K13-099647`-style values are a chassis number; 3–4 digit numbers under a 千円 header are a price.
- If a required field matches no column, still return the rows with that field `null` and a `Required` error. The admin can type the values in.

### 4.2 Translation and normalisation

1. **Identifiers and numbers are never translated:** only normalised (NFKC, half-width, trim). This covers `vinChassis`, `modelCode`, `lotNo` and the numeric fields.
2. **Rules before AI:** apply the dictionaries in §3 (fuel, history, welfare, inspection, transmission, colours, Nissan models and grades) and the unit and era conversions first. Most cells need no AI.
3. **AI for the rest:** collect the **distinct** Japanese strings still left, per field (e.g. every remark, every unknown grade). Translate them in batches of about 50 strings per call, run in parallel, giving the field name and format as context. Ask for JSON and validate it.
4. **Cache** each translation by `(field, source text)` in the database, so the same model or remark is never translated twice, across files and admins.
5. **On failure:** if a batch fails after one retry, keep the original text as the value, add a warning to the row ("Couldn't translate automatically. Check this value.") and carry on. Never fail the whole request because of translation.
6. Fill `original` and `translated` as described in §2.

Use the platform's existing LLM provider and keys. Send only cell text and headers; never user details or tokens. Log sizes and timings, not content.

### 4.3 Checks

- Run the §3 checks on each row's values.
- Duplicate chassis numbers in the file: give each affected row a row-level error naming the other line.
- Look up each chassis number among existing vehicles:
  - found and not sold → `mode: UPDATE`;
  - found and `SOLD` → row error "This chassis is already sold.";
  - not found → `CREATE`.
- Add a warning when the chassis has no photos yet ("No photos yet. Use Bulk upload images.").

---

## 5. `POST /api/v1/vehicle-imports/commit`

Bearer token, role `AUTOHUB_ADMIN`. Header `Idempotency-Key: <uuid>`. The frontend keeps the same key while it retries the same rows, and makes a new one after any edit. A repeat with a key already used returns the first response and creates nothing.

### Request

```json
{
  "fileName": "nps-2026-12.csv",
  "publish": false,
  "rows": [
    { "line": 2, "values": { "vinChassis": "DR17V-290631", "model": "NV100 Clipper", "grade": "DX", "color": "White", "fuelType": "Gasoline", "odometerKm": "84000", "firstRegistration": "2018.11", "auctionCondition": "R CC", "carCostJPY": "230000", "japanLocation": "Yokohama", "inspectionExpiry": "Deregistered", "remarks": "Repair history" } }
  ]
}
```

- `rows` are only the rows the admin kept (1–2,000). `values` are the §3 keys, as **strings**, with empty fields left out.
- `publish: false` saves drafts; `true` publishes Buy Now listings for the Settings `listingHours`.
- The values come from the admin, not from the extract, and may have been edited. **Re-run every §3 check**, the duplicate check within `rows`, and the chassis lookup. Convert to the database types (integers for `odometerKm`, `carCostJPY`, `doors`; `year` from `firstRegistration`; `make: "Nissan"`).

### Responses

- **`201`**: all rows were saved in **one transaction**, through the same service as `POST /vehicles/batch` with `upsert: true`, so stock IDs, price snapshots and audit logs behave the same.
  - New chassis numbers are created; existing, unsold ones are updated.
  - Record an import batch (`importBatchId` on each vehicle) so the run shows in `GET /api/v1/vehicle-imports`.

  ```json
  {
    "importBatchId": "uuid",
    "publish": false,
    "createdCount": 5,
    "updatedCount": 1,
    "totalNZD": 152430.55,
    "vehicles": [
      { "line": 2, "vehicleId": "uuid", "stockId": "NIS-2026-9101", "action": "CREATED", "title": "2018 Nissan NV100 Clipper", "totalBuyPriceNZD": 9410.22 }
    ]
  }
  ```

  `totalBuyPriceNZD` is priced with the current settings. `totalNZD` is their sum. The frontend shows a "saved as draft" screen with these vehicles, or opens Vehicle Catalogues after publishing.
- **`422`**: one or more rows fail a check. **Nothing is saved.** Use the standard error body plus `rows`:

  ```json
  {
    "statusCode": 422,
    "error": "Unprocessable Entity",
    "message": "2 rows didn't pass the check.",
    "requestId": "abc",
    "rows": [
      { "line": 4, "errors": [{ "field": "vinChassis", "message": "This chassis is already sold." }] },
      { "line": 9, "errors": [{ "field": "odometerKm", "message": "Whole number" }] }
    ]
  }
  ```

  The frontend puts these errors back on the rows, switches the table to "Need attention", and lets the admin fix or exclude them.
- Other errors use the standard body: `400` bad body, `403` wrong role, `409` idempotency key reused with a different body, `413` too large.

---

## 6. Audit

Log `vehicle_import.extracted` (file name, row count, translated cells, unmatched columns) and `vehicle_import.committed` (file name, publish flag, created and updated counts, `importBatchId`) under the admin's user ID, like other admin actions.

---

## 7. Acceptance checks (use "Try a sample" on `/admin/upload`)

1. **Extract** returns 6 rows:
   - with every §3 key in `values`;
   - 車台番号 → `vinChassis` and 走行(千km) → `odometerKm` (`84` → `"84000"`), 希望価格(千円) → `carCostJPY` (`380` → `"380000"`);
   - NV100クリッパー → `NV100 Clipper`, 抹消 → `Deregistered`, 福祉車両 課税 → `welfareVehicle: Taxable`, レンタカー使用 → `vehicleHistory: Rental`;
   - `AT` gives a transmission warning, not an error;
   - `japanLocation` is `null` with no error (optional);
   - `stats.translatedCells` > 0.
2. **Commit:** commit returns `201` with `createdCount` 6, with or without a Japan location set for the rows.
3. **Idempotency:** the same commit again with the same `Idempotency-Key` returns the same body and creates nothing.
4. **Duplicates:** a file with the same chassis twice puts a row-level error on both rows.
5. **Commit check:** a commit with `odometerKm: "84k"` returns `422` with that line and field, and saves nothing.
6. **Update:** a row whose chassis matches an existing unsold vehicle comes back with `mode: UPDATE`, and commit updates that vehicle (`updatedCount` 1).
