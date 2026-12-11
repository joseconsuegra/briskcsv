// worker.js

let db = null;
let sqlite3 = null;
const DB_FILENAME = 'visor_csv_masivo.sqlite3';
const WORKER_VERSION = '1.0';

// --- SYSTEM INITIALIZATION ---
(async function init() {
    try {
        postMessage({ type: 'log', msg: '⏳ Downloading SQLite WASM engine...' });
        importScripts('sqlite3.js'); 
        
        postMessage({ type: 'log', msg: '⏳ Initializing WASM module...' });
        sqlite3 = await self.sqlite3InitModule();
        
        await mountFreshDatabase();
        postMessage({ type: 'ready', data: { version: WORKER_VERSION } });
    } catch (err) {
        postMessage({ type: 'error', msg: 'Failed to start SQLite: ' + err.message });
    }
})();

// Cierra la BD previa, elimina el fichero físico en OPFS para evitar fragmentación y monta una limpia
async function mountFreshDatabase() {
    if (db) {
        try { db.close(); } catch (e) {}
        db = null;
    }

    try {
        if (navigator.storage && navigator.storage.getDirectory) {
            const root = await navigator.storage.getDirectory();
            try {
                await root.removeEntry(DB_FILENAME);
            } catch (e) {
                // El archivo aún no existía, ignoramos
            }
        }
        db = new sqlite3.oo1.OpfsDb('/' + DB_FILENAME);
        postMessage({ type: 'log', msg: '✅ Clean database mounted on disk (OPFS).' });
    } catch (opfsErr) {
        postMessage({ type: 'log', msg: '⚠️ OPFS unavailable. Falling back to RAM.' });
        db = new sqlite3.oo1.DB(':memory:', 'ct');
    }
}

// --- MESSAGE RECEPTION FROM UI ---
self.onmessage = async function(e) {
    const { action, payload } = e.data;
    if (!sqlite3) return;
    try {
        if (action === 'analyze_file') {
            const file = payload;
            const fileSize = file.size; 
            
            // 1. Limpieza completa del archivo OPFS previo
            await mountFreshDatabase();

            postMessage({ type: 'log', msg: 'Sampling file to detect encoding and structure...' });
            
            // 2. Detectar codificación (UTF-8 vs Windows-1252)
            const encoding = await detectEncoding(file);
            postMessage({ type: 'log', msg: `🔤 Encoding detected: [ ${encoding.toUpperCase()} ]` });

            // 3. Obtener muestra a nivel de bytes
            const sampleLines = await getCSVSample(file, 100, encoding);
            
            // 4. Detectar delimitador
            const delimiter = detectDelimiter(sampleLines);
            let delimiterName = delimiter === '\t' ? 'Tab (\\t)' : delimiter;
            postMessage({ type: 'log', msg: `🔍 Automatic delimiter detected: [ ${delimiterName} ]` });

            // 5. Analizar esquema y crear tabla sin índices secundarios ni AUTOINCREMENT innecesario
            const schema = analyzeSample(sampleLines, delimiter);
            postMessage({ type: 'log', msg: `Schema detected. Columns: ${schema.columns.length}, Header: ${schema.hasHeader ? 'Yes' : 'No'}` });
            
            createTable(schema);
            postMessage({ type: 'schema_ready', data: schema });
            
            // 6. Importación masiva optimizada
            await startMassiveImport(file, schema, fileSize, delimiter, encoding);
        }
        if (action === 'query_data') handleQuery(payload);
        if (action === 'get_distinct') handleDistinct(payload);
    } catch (error) {
        postMessage({ type: 'error', msg: error.message });
    }
};

// ==========================================
// CORE FUNCTIONS (Encoding, Fast Parsing & Analysis)
// ==========================================

async function detectEncoding(file) {
    const slice = file.slice(0, 65536);
    const buffer = await slice.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    
    let end = bytes.length;
    if (end === 65536) {
        while (end > 0 && (bytes[end - 1] & 0xC0) === 0x80) {
            end--;
        }
        if (end > 0 && (bytes[end - 1] & 0x80) !== 0) {
            end--;
        }
    }

    try {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        decoder.decode(bytes.subarray(0, end));
        return 'utf-8';
    } catch (e) {
        return 'windows-1252';
    }
}

// Fast-path: si la línea no tiene comillas, usa split() nativo en C++
function parseCSVLine(text, separator = ',') {
    if (text.indexOf('"') === -1) {
        const parts = text.split(separator);
        for (let i = 0; i < parts.length; i++) {
            parts[i] = parts[i].trim();
        }
        return parts;
    }

    const result = [];
    let current = '';
    let inQuotes = false;
    
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === '"') {
            if (inQuotes && text[i + 1] === '"') {
                current += '"'; 
                i++;
            } else {
                inQuotes = !inQuotes; 
            }
        } else if (char === separator && !inQuotes) {
            result.push(current.trim());
            current = '';
        } else {
            current += char;
        }
    }
    result.push(current.trim());
    return result;
}

function detectDelimiter(lines) {
    if (!lines || lines.length === 0) return ',';
    
    const candidates = ['¦', ',', ';', '\t', '|'];
    let bestDelimiter = ',';
    let maxCols = 1;

    const sampleSize = Math.min(lines.length, 10);
    
    for (const sep of candidates) {
        let isConsistent = true;
        let firstRowCount = parseCSVLine(lines[0], sep).length;
        
        if (firstRowCount <= 1) continue;
        
        for (let i = 1; i < sampleSize; i++) {
            if (parseCSVLine(lines[i], sep).length !== firstRowCount) {
                isConsistent = false;
                break;
            }
        }

        if (isConsistent && firstRowCount > maxCols) {
            maxCols = firstRowCount;
            bestDelimiter = sep;
        }
    }
    
    if (maxCols === 1) {
        for (const sep of candidates) {
            let count = parseCSVLine(lines[0], sep).length;
            if (count > maxCols) {
                maxCols = count;
                bestDelimiter = sep;
            }
        }
    }

    return bestDelimiter;
}

// Lectura de muestra directa por bytes
async function getCSVSample(file, maxLines, encoding) {
    const reader = file.stream().getReader();
    const decoder = new TextDecoder(encoding);
    const lines = [];
    let leftover = new Uint8Array(0);

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        let chunk = value;
        if (leftover.length > 0) {
            const combined = new Uint8Array(leftover.length + value.length);
            combined.set(leftover, 0);
            combined.set(value, leftover.length);
            chunk = combined;
            leftover = new Uint8Array(0);
        }

        const lastNewline = chunk.lastIndexOf(0x0A);
        if (lastNewline === -1) {
            leftover = chunk;
            continue;
        }

        const text = decoder.decode(chunk.subarray(0, lastNewline));
        leftover = chunk.subarray(lastNewline + 1);

        const parts = text.split('\n');
        for (let i = 0; i < parts.length; i++) {
            const line = parts[i].endsWith('\r') ? parts[i].slice(0, -1) : parts[i];
            if (line.trim() !== '') {
                lines.push(line);
                if (lines.length >= maxLines) {
                    reader.cancel();
                    return lines;
                }
            }
        }
    }

    if (leftover.length > 0) {
        const text = decoder.decode(leftover).trim();
        if (text !== '') lines.push(text);
    }
    return lines;
}

function analyzeSample(lines, delimiter) {
    if (lines.length === 0) throw new Error("The CSV file is empty.");
    
    const rows = lines.map(line => parseCSVLine(line, delimiter));
    const numCols = rows[0].length;

    const inferType = (val) => {
        if (val === '') return 'NULL';
        if (/^(true|false|1|0)$/i.test(val)) return 'BOOLEAN';
        if (/^-?\d+$/.test(val)) return 'INTEGER';
        if (/^-?\d+\.\d+$/.test(val)) return 'REAL';
        if (/^\d{4}-\d{2}-\d{2}/.test(val)) return 'TEXT_DATE'; 
        return 'TEXT';
    };

    const row0Types = rows[0].map(inferType);
    const dataTypes = new Array(numCols).fill('INTEGER');
    
    let stringCountRow0 = 0;
    let camelCaseOrUnderscoreCountRow0 = 0;
    let differentTypeCount = 0;

    for (let j = 0; j < numCols; j++) {
        if (row0Types[j] === 'TEXT') stringCountRow0++;
        if (/^[a-zA-Z0-9_À-ÿ]+$/.test(rows[0][j]) && (rows[0][j].includes('_') || /^[A-ZÀ-Ý][a-zà-ÿ]+[A-ZÀ-Ý]/.test(rows[0][j]))) {
            camelCaseOrUnderscoreCountRow0++;
        }
    }

    for (let i = 1; i < rows.length; i++) {
        for (let j = 0; j < numCols; j++) {
            const currentType = dataTypes[j];
            const cellType = inferType(rows[i][j]);
            if (cellType === 'NULL') continue;
            
            if (currentType === 'INTEGER' && cellType === 'REAL') dataTypes[j] = 'REAL';
            else if (cellType === 'TEXT' || cellType === 'TEXT_DATE') dataTypes[j] = 'TEXT';
            else if (cellType === 'BOOLEAN' && currentType !== 'TEXT') dataTypes[j] = 'BOOLEAN';
        }
    }

    for (let j = 0; j < numCols; j++) {
        if (row0Types[j] === 'TEXT' && (dataTypes[j] === 'INTEGER' || dataTypes[j] === 'REAL' || dataTypes[j] === 'BOOLEAN' || dataTypes[j] === 'TEXT_DATE')) {
            differentTypeCount++;
        }
    }

    let hasHeader = false;
    if (stringCountRow0 === numCols && differentTypeCount > 0) hasHeader = true;
    if (camelCaseOrUnderscoreCountRow0 > (numCols * 0.3)) hasHeader = true;

    const emptyRow1Count = rows[1] ? rows[1].filter(v => v === '').length : 0;
    const emptyRow0Count = rows[0].filter(v => v === '').length;
    if (emptyRow0Count === 0 && emptyRow1Count > (numCols * 0.2)) hasHeader = true;

    let headers = [];
    if (hasHeader) {
        const usedNames = new Set();
        headers = rows[0].map((h, i) => {
            let cleanH = h.trim().replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_À-ÿ]/g, '');
            if (/^\d/.test(cleanH) || cleanH === '') cleanH = `col_${i}`;
            
            let finalName = cleanH;
            let counter = 1;
            while (usedNames.has(finalName.toLowerCase())) {
                finalName = `${cleanH}_${counter++}`;
            }
            usedNames.add(finalName.toLowerCase());
            return finalName;
        });
    } else {
        headers = Array.from({length: numCols}, (_, i) => `col_${i}`);
        row0Types.forEach((t, j) => {
            if (t === 'TEXT' || (t === 'REAL' && dataTypes[j] === 'INTEGER')) dataTypes[j] = 'TEXT';
        });
    }

    const mapToSqlite = (type) => {
        if (type === 'BOOLEAN' || type === 'TEXT_DATE' || type === 'NULL') return 'TEXT';
        return type;
    };

    return {
        hasHeader,
        columns: headers.map((name, i) => ({
            name: name,
            sqliteType: mapToSqlite(dataTypes[i])
        }))
    };
}

function createTable(schema) {
    db.exec(`DROP TABLE IF EXISTS csv_data;`);
    const createCols = schema.columns.map(c => `"${c.name}" ${c.sqliteType}`).join(', ');
    db.exec(`CREATE TABLE csv_data (csvv_internal_id INTEGER PRIMARY KEY, ${createCols});`);
}

function formatDuration(ms) {
    const totalSeconds = ms / 1000;
    if (totalSeconds < 60) {
        return `${totalSeconds.toFixed(2)}s`;
    }

    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (hours > 0) {
        const hText = `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
        const mText = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
        const sInt = Math.round(seconds);
        const sText = `${sInt} ${sInt === 1 ? 'second' : 'seconds'}`;
        return `${hText} ${mText} and ${sText}`;
    }

    const mText = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
    return `${mText} and ${seconds.toFixed(2)}s`;
}

// ==========================================
// ULTRA-FAST MASSIVE IMPORT
// ==========================================

async function startMassiveImport(file, schema, fileSize, delimiter, encoding) {
    const startTime = performance.now();
    postMessage({ type: 'log', msg: '🚀 Starting high-speed import...' });

    // 1. PRAGMAs agresivos para máxima velocidad de escritura en SQLite WASM / OPFS
    db.exec(`
        PRAGMA journal_mode = OFF;
        PRAGMA synchronous = OFF;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -64000;
        PRAGMA locking_mode = EXCLUSIVE;
    `);

    const numCols = schema.columns.length;
    const colNames = schema.columns.map(c => `"${c.name}"`).join(', ');
    const singleRowPlaceholders = `(${Array(numCols).fill('?').join(',')})`;

    // 2. Inserciones multi-fila respetando el límite de 32.766 parámetros de SQLite
    const ROWS_PER_STMT = Math.max(1, Math.min(500, Math.floor(32000 / numCols)));
    const multiPlaceholders = Array(ROWS_PER_STMT).fill(singleRowPlaceholders).join(',');

    const multiInsertSQL = `INSERT INTO csv_data (${colNames}) VALUES ${multiPlaceholders}`;
    const singleInsertSQL = `INSERT INTO csv_data (${colNames}) VALUES ${singleRowPlaceholders}`;

    const multiStmt = db.prepare(multiInsertSQL);
    const singleStmt = db.prepare(singleInsertSQL);

    // 3. Una única transacción gigante para toda la importación
    db.exec('BEGIN TRANSACTION;');

    const reader = file.stream().getReader();
    const decoder = new TextDecoder(encoding);

    let leftover = new Uint8Array(0);
    let isFirstLine = true;
    let totalInserted = 0;
    let bytesProcessed = 0;
    const totalBytes = fileSize || 1;
    let lastReportedPercent = 0;

    // Buffer plano reutilizable para evitar presión sobre el Garbage Collector
    const batchSizeParams = ROWS_PER_STMT * numCols;
    const flatParams = new Array(batchSizeParams);
    let paramIdx = 0;
    let rowsInBatch = 0;

    const pushRow = (line) => {
        if (line.length === 0) return;

        if (isFirstLine) {
            isFirstLine = false;
            if (schema.hasHeader) return;
        }

        const parsed = parseCSVLine(line, delimiter);
        const len = parsed.length;

        for (let i = 0; i < numCols; i++) {
            const val = i < len ? parsed[i] : '';
            flatParams[paramIdx++] = val === '' ? null : val;
        }
        rowsInBatch++;

        if (rowsInBatch === ROWS_PER_STMT) {
            multiStmt.bind(flatParams).step();
            multiStmt.reset();
            totalInserted += ROWS_PER_STMT;
            paramIdx = 0;
            rowsInBatch = 0;
        }
    };

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            bytesProcessed += value.byteLength;

            let chunk = value;
            if (leftover.length > 0) {
                const combined = new Uint8Array(leftover.length + value.length);
                combined.set(leftover, 0);
                combined.set(value, leftover.length);
                chunk = combined;
                leftover = new Uint8Array(0);
            }

            // Buscamos el último salto de línea (0x0A) directamente en los bytes
            const lastNewline = chunk.lastIndexOf(0x0A);
            if (lastNewline === -1) {
                leftover = chunk;
                continue;
            }

            // Decodificamos todo el bloque de líneas completas de una sola vez
            const text = decoder.decode(chunk.subarray(0, lastNewline));
            leftover = chunk.subarray(lastNewline + 1);

            let lineStart = 0;
            let nlIdx = text.indexOf('\n', lineStart);
            while (nlIdx !== -1) {
                let lineEnd = nlIdx;
                if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) { // '\r'
                    lineEnd--;
                }
                if (lineEnd > lineStart) {
                    pushRow(text.slice(lineStart, lineEnd));
                }
                lineStart = nlIdx + 1;
                nlIdx = text.indexOf('\n', lineStart);
            }
            if (lineStart < text.length) {
                let lineEnd = text.length;
                if (text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
                if (lineEnd > lineStart) {
                    pushRow(text.slice(lineStart, lineEnd));
                }
            }

            // Reporte de progreso cada 0.5%
            const percent = Math.min(99.9, (bytesProcessed / totalBytes) * 100);
            if (percent - lastReportedPercent >= 0.5) {
                postMessage({ 
                    type: 'progress', 
                    data: { rows: totalInserted + rowsInBatch, percent: percent.toFixed(1) } 
                });
                lastReportedPercent = percent;
            }
        }

        // Procesar última línea restante si el archivo no terminaba en salto de línea
        if (leftover.length > 0) {
            const lastLine = decoder.decode(leftover).trim();
            if (lastLine.length > 0) {
                pushRow(lastLine);
            }
        }

        // Vaciar las filas sobrantes que no completaron un bloque multi-fila
        if (rowsInBatch > 0) {
            const singleRow = new Array(numCols);
            for (let r = 0; r < rowsInBatch; r++) {
                const offset = r * numCols;
                for (let c = 0; c < numCols; c++) {
                    singleRow[c] = flatParams[offset + c];
                }
                singleStmt.bind(singleRow).step();
                singleStmt.reset();
            }
            totalInserted += rowsInBatch;
        }

        db.exec('COMMIT;');
    } catch (err) {
        try { db.exec('ROLLBACK;'); } catch (e) {}
        throw err;
    } finally {
        multiStmt.finalize();
        singleStmt.finalize();
    }

    const elapsedMs = performance.now() - startTime;
    const elapsedText = formatDuration(elapsedMs);
    const rowsPerSec = Math.round(totalInserted / Math.max(0.01, elapsedMs / 1000));

    postMessage({ 
        type: 'progress', 
        data: { rows: totalInserted, percent: '100.0' } 
    });
    postMessage({ 
        type: 'log', 
        msg: `✅ Import 100% completed in ${elapsedText} (${rowsPerSec.toLocaleString()} rows/sec). Total: ${totalInserted.toLocaleString()} records.` 
    });
    postMessage({ type: 'import_done' });
}

// ==========================================
// SQL QUERIES
// ==========================================

function handleQuery(payload) {
    const { column, value, limit, offset, sortCol, sortOrder } = payload;
    let whereClause = '';
    let bindArgs = [];
    
    if (value && value.trim() !== '') {
        whereClause = ` WHERE "${column}" LIKE ?`;
        bindArgs.push(`%${value}%`);
    }

    let total = 0;
    db.exec({
        sql: `SELECT COUNT(*) as count FROM csv_data` + whereClause,
        bind: bindArgs,
        rowMode: 'object',
        callback: function(row) { total = row.count; }
    });

    let orderClause = 'ORDER BY csvv_internal_id ASC';
    if (sortCol && sortOrder !== 'NONE') {
        orderClause = `ORDER BY "${sortCol}" ${sortOrder}, csvv_internal_id ASC`;
    }

    const sql = `SELECT * FROM csv_data ${whereClause} ${orderClause} LIMIT ? OFFSET ?`;
    const dataBindArgs = [...bindArgs, limit, offset];
    
    const rows = [];
    db.exec({
        sql: sql,
        bind: dataBindArgs,
        rowMode: 'object',
        callback: function(row) { rows.push(row); }
    });
    
    postMessage({ type: 'query_result', data: { rows: rows, total: total } });
}

function handleDistinct(payload) {
    const { column } = payload;
    const sql = `SELECT DISTINCT "${column}" AS val FROM csv_data WHERE "${column}" IS NOT NULL LIMIT 101`;
    const rows = [];
    db.exec({
        sql: sql,
        rowMode: 'object',
        callback: function(row) { rows.push(row.val); }
    });

    if (rows.length > 100) {
        postMessage({ type: 'distinct_result', data: { error: `Column '${column}' has more than 100 distinct values.` } });
    } else {
        postMessage({ type: 'distinct_result', data: { values: rows } });
    }
}
