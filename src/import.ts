// Chrome CSV: RFC 4180 quoting, embedded newlines, BOM, and optional note column.
// Input can contain plaintext secrets. Parse within explicit size/shape limits;
// never log rows or write an intermediate copy.
export function parseChromeCsv(text: string) {
  if (text.length > 10 * 1024 * 1024) throw new Error("CSV exceeds the import size limit.");
  const MAX_ROWS = 10001, MAX_COLUMNS = 32, MAX_FIELD = 65536;
  const rows: string[][] = []; let row: string[] = []; let field = ""; let quoted = false; let closed = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i=0;i<text.length;i++) {
    if (field.length > MAX_FIELD) throw new Error("CSV field exceeds 65,536 characters.");
    if (row.length >= MAX_COLUMNS) throw new Error("CSV has too many columns.");
    if (rows.length > MAX_ROWS) throw new Error("Import at most 10,000 entries at once.");
    const c=text[i];
    if(quoted) {
      if(c === '"') { if(text[i+1] === '"') {field+='"';i++;} else {quoted=false;closed=true;} }
      else field+=c;
    } else if(c === ',' || c === '\n' || c === '\r') {
      row.push(field);field="";closed=false;
      if(c!==','){if(c==='\r' && text[i+1]==='\n')i++;if(row.some(s=>s!==""))rows.push(row);row=[];}
    } else if(c === '"' && !field && !closed) quoted=true;
    else {if(closed || c==='"')throw new Error("Invalid CSV quoting.");field+=c;}
  }
  if (field.length > MAX_FIELD) throw new Error("CSV field exceeds 65,536 characters.");
  if (row.length >= MAX_COLUMNS) throw new Error("CSV has too many columns.");
  if(quoted)throw new Error("The CSV has an unfinished quoted field.");
  row.push(field);if(row.some(s=>s!==""))rows.push(row);
  const header=rows.shift()?.map(s=>s.trim().toLowerCase()) ?? [];
  for(const key of ["name","url","username","password"]) if(!header.includes(key))throw new Error("Expected a Chrome password export with name, url, username, and password columns.");
  if(new Set(header).size!==header.length)throw new Error("Duplicate CSV column names.");
  if(rows.length>10000)throw new Error("Import at most 10,000 entries at once.");
  return rows.map((r,i)=>{
    if(r.length!==header.length)throw new Error("Unexpected column count in row "+(i+2));
    const get=(key:string)=>r[header.indexOf(key)] ?? "";
    if(!get("password"))throw new Error("Missing password in row "+(i+2));
    return {name:get("name") || get("url") || "Imported account",website:get("url"),username:get("username"),password:get("password"),notes:get("note") || get("notes")};
  });
}
