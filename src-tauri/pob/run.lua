-- Run Path of Building (PoE2) headless under luajit and execute a Lua file inside it.
-- Usage (from anywhere):
--   scripts/pob-headless/pob.sh SCRIPT.lua [ARGS...]
-- The PoB source is a clone at $POB_SRC (default ~/Games/PathOfBuilding-PoE2-src).
-- Inside SCRIPT, PoB's globals are available: build, newBuild(), loadBuildFromXML(xml, name),
-- runCallback("OnFrame"), and `arg` holds ARGS.

local script = arg[1]
assert(script, "usage: run.lua SCRIPT.lua [ARGS...]")
local scriptArgs = { }
for i = 2, #arg do scriptArgs[#scriptArgs + 1] = arg[i] end

-- PoB's entry files start with a "#@" marker line that plain dofile can't parse
-- (the Windows host strips it); strip it here for every dofile.
function dofile(path)
	local f = assert(io.open(path, "rb"))
	local src = f:read("*a"):gsub("^#[^\n]*", "")
	f:close()
	return assert(loadstring(src, "@" .. path))()
end

-- lua-utf8 is a native module (Arch: extra/lua51-luautf8). PoB uses it only in number
-- formatting (Common.lua) and text boxes (EditControl.lua); fall back to the string
-- library, which is right for the ASCII digits and separators involved.
if not pcall(require, "lua-utf8") then
	package.loaded["lua-utf8"] = {
		find = string.find, gsub = string.gsub, match = string.match, sub = string.sub,
		reverse = string.reverse, len = string.len,
		next = function(s, i) i = (i or 0) + 1; if i <= #s then return i end end,
	}
end

dofile("HeadlessWrapper.lua")

-- The headless stubs make Inflate/Deflate no-ops (they're SimpleGraphic natives on Windows), so
-- build codes (base64url of zlib-deflated XML) can't be read or written. Back them with zlib: the
-- system's on Linux (libz.so.1: a desktop without zlib's dev package has no plain libz.so), and on
-- Windows PoB's own z.dll, which the distribution build puts next to luajit.exe (scripts/pob-bundle.sh).
-- Deflate with isGzip (trade-site links) isn't needed here and isn't supported.
do
	local ffi = require("ffi")
	ffi.cdef[[
		unsigned long compressBound(unsigned long sourceLen);
		int compress2(uint8_t *dest, unsigned long *destLen, const uint8_t *source, unsigned long sourceLen, int level);
		int uncompress(uint8_t *dest, unsigned long *destLen, const uint8_t *source, unsigned long sourceLen);
	]]
	local z
	for _, name in ipairs(ffi.os == "Windows" and { "z", "zlib1" } or { "z", "libz.so.1", "libz.1.dylib" }) do
		local ok, lib = pcall(ffi.load, name)
		if ok then z = lib break end
	end
	assert(z, "zlib not found")
	function Deflate(data, isGzip)
		if isGzip then return nil, "gzip not supported headless" end
		local len = ffi.new("unsigned long[1]", z.compressBound(#data))
		local buf = ffi.new("uint8_t[?]", len[0])
		local rc = z.compress2(buf, len, data, #data, 9)
		if rc ~= 0 then return nil, "zlib compress2 error " .. rc end
		return ffi.string(buf, len[0])
	end
	function Inflate(data)
		local size = math.max(#data * 8, 65536)
		for _ = 1, 8 do
			local len = ffi.new("unsigned long[1]", size)
			local buf = ffi.new("uint8_t[?]", size)
			local rc = z.uncompress(buf, len, data, #data)
			if rc == 0 then return ffi.string(buf, len[0]) end
			if rc ~= -5 then return nil, "zlib uncompress error " .. rc end -- -5 = Z_BUF_ERROR
			size = size * 4
		end
		return nil, "inflated data too large"
	end
end

-- A PoB build code (base64url of zlib-deflated XML, as PoB's Export and pobb.in give it) → XML.
-- Text that already is build XML is returned as is.
function pobCodeToXML(code)
	if code:find("<PathOfBuilding") then return code end
	code = code:gsub("%s", "")
	local xml, err = Inflate(common.base64.decode((code:gsub("-", "+"):gsub("_", "/"))))
	if not xml or #xml == 0 or not xml:find("<PathOfBuilding") then
		return nil, "not a PoB build code" .. (err and (": " .. err) or "")
	end
	return xml
end

-- The current build as a code (inverse of pobCodeToXML).
function pobBuildCode()
	return (common.base64.encode(assert(Deflate(build:SaveDB("code")))):gsub("+", "-"):gsub("/", "_"))
end
arg = scriptArgs
dofile(script)
