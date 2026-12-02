-- "Find best" for one equipment slot: what each trade stat that can roll on the slot's item is worth
-- on this build, as weights for the trade site's weighted-sum search. A port of PoB's own Trader
-- "Find best" (Classes/TradeQueryGenerator.lua: GenerateModWeights / FinishQuery, MIT, see
-- THIRD_PARTY.md), with the Tree tab's objective instead of PoB's sum of plain ratios.
--
-- How: the slot's item is replaced by a blank rare of the same base type ("Stat Tester"), then each
-- mod in PoB's trade-stat table (Data/QueryMods.lua: trade stat id, text, min / max per item
-- category) is put on it alone at the middle of its range and the build recalculated. Its worth =
-- Σ weight × ln(stat ÷ the stat with the blank base) × 100 (a stat at 0 or below counts its change
-- ÷ 100, as tree.lua does), and its weight per point = worth ÷ the value tried. In logs, mods that
-- multiply DPS independently (attack speed and added damage, say) add up, which a weighted sum can
-- express; mods of one "increased" bucket still overlap, so a sum of several overstates them a little.
--
-- Request: {cmd:"find_best", slot, weights:[{stat, weight}] (stat "dps" = the build's DPS stat),
--           corrupted?: bool (also Vaal implicits), runes?: bool (also rune / soul core stats)}
-- Response: {ok, find:{slot, base, replaces, category, category_key, level, current, mods:[…], floors:[…], …}}
return function(ctx)
	local num, obj = ctx.num, ctx.obj
	local tradeHelpers = LoadModule("Classes/TradeHelpers")
	local modData
	local function queryMods()
		modData = modData or LoadModule("Data/QueryMods.lua")
		return modData
	end

	-- as TradeQueryGenerator's swapInverse
	local function swapInverse(line)
		if line:match("increased") then return (line:gsub("([^ ]+) increased", "%1 reduced"))
		elseif line:match("reduced") then return (line:gsub("([^ ]+) reduced", "%1 increased"))
		elseif line:match("more") then return (line:gsub("([^ ]+) more", "%1 less"))
		elseif line:match("less") then return (line:gsub("([^ ]+) less", "%1 more"))
		elseif line:match("expires ([^ ]+) slower") then return (line:gsub("([^ ]+) slower", "%1 faster"))
		elseif line:match("expires ([^ ]+) faster") then return (line:gsub("([^ ]+) faster", "%1 slower"))
		end
		return line
	end

	-- The mod line PoB parses for a trade stat at `value` (as GenerateModWeights builds it).
	local function modLine(entry, value)
		local s = entry.specialCaseData or { }
		local line
		if (value == 1 or value == -1) and s.overrideModLineSingular then line = s.overrideModLineSingular
		elseif value ~= 1 and value ~= -1 and s.overrideModLinePlural then line = s.overrideModLinePlural
		elseif s.overrideModLine then line = s.overrideModLine
		else line = entry.tradeMod.text end
		if entry.invertOnNegative and value < 0 then
			line = swapInverse(line)
			value = -value
		end
		if line:find("+#", 1, true) and value >= 0 then
			line = line:gsub("#", value)
		elseif entry.usePositiveSign and value >= 0 then
			line = line:gsub("#", "+" .. tostring(value))
		else
			line = line:gsub("+?#", value)
		end
		return (line:gsub("%(Local%)", ""))
	end

	-- A base for an empty armour / jewellery slot: the highest-level one the character can wear.
	local SLOT_TYPE = { Helmet = "Helmet", ["Body Armour"] = "Body Armour", Gloves = "Gloves", Boots = "Boots",
		Amulet = "Amulet", ["Ring 1"] = "Ring", ["Ring 2"] = "Ring", ["Ring 3"] = "Ring", Belt = "Belt" }
	local function emptyBase(slotName)
		local t = SLOT_TYPE[slotName]
		if not t then return nil end
		local best, bestLevel
		for name, b in pairs(data.itemBases) do
			local lvl = b.req and b.req.level or 0
			if b.type == t and not b.hidden and lvl <= (build.characterLevel or 1) and (not best or lvl > bestLevel or (lvl == bestLevel and name < best)) then
				best, bestLevel = name, lvl
			end
		end
		return best
	end

	local SECTIONS = { { "Explicit", "explicit" }, { "Implicit", "implicit" }, { "Corrupted", "corrupted", "corrupted" }, { "Rune", "rune", "runes" } }
	local FLOOR_RES = { { "Fire", "pseudo.pseudo_total_fire_resistance", "Fire Resistance" },
		{ "Cold", "pseudo.pseudo_total_cold_resistance", "Cold Resistance" },
		{ "Lightning", "pseudo.pseudo_total_lightning_resistance", "Lightning Resistance" } }
	local FLOOR_ATTR = { { "Str", "pseudo.pseudo_total_strength", "Strength" },
		{ "Dex", "pseudo.pseudo_total_dexterity", "Dexterity" },
		{ "Int", "pseudo.pseudo_total_intelligence", "Intelligence" } }

	-- req.main_skill: the skill group whose DPS counts (the Tree tab's "DPS from"; PoB's character
	-- import often leaves a buff as the main skill), for this run only.
	local function setMain(i)
		build.mainSocketGroup = i
		build.buildFlag = true
		runCallback("OnFrame")
		ctx.refresh()
	end
	local findBest
	local function label(g) return g.displayLabel or (g.gemList[1] and g.gemList[1].nameSpec) or nil end
	-- Without req.main_skill, as the Tree tab defaults it: the skill named req.dps_skill (the
	-- character's pick there), else PoB's main skill when it has DPS, else the usable skill with the
	-- most. A Full DPS build keeps its main skill (it doesn't matter then).
	local function defaultMain(req)
		local _, base = ctx.calculator()
		if ctx.dpsStat() == "FullDPS" then return nil end
		local usable = { }
		for i, g in ipairs(build.skillsTab.socketGroupList) do
			if g.enabled ~= false and #(g.gemList or { }) > 0 and not (ctx.groupNeedsLevel and ctx.groupNeedsLevel(g)) then usable[#usable + 1] = i end
		end
		if req.dps_skill then
			for _, i in ipairs(usable) do if label(build.skillsTab.socketGroupList[i]) == req.dps_skill then return i end end
		end
		if (num(base.CombinedDPS) or 0) > 0 then return nil end
		local orig, best, bestDps = build.mainSocketGroup, nil, 0
		for _, i in ipairs(usable) do
			setMain(i)
			local _, out = ctx.calculator()
			if (num(out.CombinedDPS) or 0) > bestDps then best, bestDps = i, out.CombinedDPS end
		end
		setMain(orig)
		return best
	end
	local function withMain(req)
		local orig = build.mainSocketGroup
		local i = tonumber(req.main_skill) or defaultMain(req)
		if i and i ~= orig then
			if not build.skillsTab.socketGroupList[i] then return { ok = false, error = "no skill group " .. i } end
			setMain(i)
		end
		local ok, r = pcall(findBest, req)
		if build.mainSocketGroup ~= orig then setMain(orig) end
		if not ok then return { ok = false, error = "PoB: " .. tostring(r) } end
		return r
	end

	function findBest(req)
		local calc, base = ctx.calculator()
		local tab = build.itemsTab
		local slot = tab.slots[req.slot or ""]
		if not slot then return { ok = false, error = "no slot " .. tostring(req.slot) } end
		if req.slot:match("^Jewel") or req.slot:match("^Flask") or req.slot:match("^Charm") then
			return { ok = false, error = "Find best covers equipment slots (weapons, armour, jewellery)" }
		end
		local current = tab.items[slot.selItemId]
		local baseName = current and current.baseName or emptyBase(req.slot)
		if not baseName then
			return { ok = false, error = req.slot .. " is empty: put a weapon in it first (its base decides what local mods are worth)" }
		end
		local probe = current or new("Item"):Item("Rarity: RARE\nStat Tester\n" .. baseName)
		local queryStr, key = tradeHelpers.getTradeCategory(req.slot, probe)
		if not key then return { ok = false, error = "PoB has no trade category for " .. (probe.base and probe.base.type or baseName) } end

		local dps = ctx.dpsStat()
		local lower = { }
		for _, s in ipairs(ctx.STATS) do if s.lower_better then lower[s.stat] = true end end
		local labels = { }
		for _, s in ipairs(ctx.STATS) do labels[s.stat] = s.label end
		local weights = { }
		for _, w in ipairs(req.weights or { }) do
			if (w.weight or 0) ~= 0 then
				local stat = w.stat == "dps" and dps or w.stat
				weights[#weights + 1] = { stat = stat, weight = w.weight, label = w.stat == "dps" and "DPS" or labels[stat] or stat }
			end
		end
		if #weights == 0 then return { ok = false, error = "give at least one stat a weight" } end

		local test = new("Item"):Item("Rarity: RARE\nStat Tester\n" .. baseName)
		local started = os.clock()
		local calcs = 0
		local function run(item)
			calcs = calcs + 1
			return calc({ repSlotName = req.slot, repItem = item })
		end
		local blank = run(test)
		local shown = { }
		for _, w in ipairs(weights) do shown[#shown + 1] = w.stat end
		for _, s in ipairs({ dps, "TotalEHP" }) do
			local dup = false
			for _, x in ipairs(shown) do dup = dup or x == s end
			if not dup then shown[#shown + 1] = s end
		end
		local ref = { }
		for _, s in ipairs(shown) do ref[s] = num(blank[s]) or 0 end
		local function worth(output)
			local total = 0
			for _, w in ipairs(weights) do
				local v, b = num(output[w.stat]) or 0, ref[w.stat]
				local d = b > 0 and math.log(math.max(v / b, 0.01)) or (v - b) / 100
				if lower[w.stat] then d = -d end
				total = total + w.weight * d
			end
			return total * 100
		end
		-- each shown stat's change from the blank base: percent, or points (resistances / a stat at 0)
		local function changes(output)
			local t = obj()
			for _, s in ipairs(shown) do
				local v, b = num(output[s]) or 0, ref[s]
				if s:match("Resist$") or b <= 0 then t[s] = v - b else t[s] = (v / b - 1) * 100 end
			end
			return t
		end

		local mods, seen, tested = { }, { }, 0
		local qm = queryMods()
		for _, sec in ipairs(SECTIONS) do
			if not sec[3] or req[sec[3]] then
				for _, entry in pairs(qm[sec[1]] or { }) do
					local range = entry[key]
					local id = entry.tradeMod and entry.tradeMod.id
					if range and id and not seen[id] then
						seen[id] = true
						local value = math.ceil((range.max - range.min) * 0.5 + range.min)
						if value ~= 0 then
							test.explicitModLines[1] = { line = modLine(entry, value), custom = true }
							test:BuildAndParseRaw()
							tested = tested + 1
							local out = run(test)
							local w = worth(out)
							if w > 0.01 then
								local m = { id = id, text = entry.tradeMod.text, section = sec[2], line = test.explicitModLines[1].line,
									value = value, min = num(range.min), max = num(range.max), worth = w, weight = w / value, changes = changes(out) }
								-- the same stat at the top of its range: a weight is per point, so a stat whose worth
								-- doesn't grow with the roll (a requirement or a condition met at some value: an
								-- Intelligence threshold, say) is overrated by it at high rolls
								local top = math.ceil(range.max)
								if top > value then
									test.explicitModLines[1] = { line = modLine(entry, top), custom = true }
									test:BuildAndParseRaw()
									local wTop = worth(run(test))
									m.top, m.top_worth = top, wTop
									m.linearity = wTop / (m.weight * top)
								end
								mods[#mods + 1] = m
							end
						end
					end
				end
			end
		end
		table.sort(mods, function(a, b)
			if a.worth ~= b.worth then return a.worth > b.worth end
			return a.id < b.id
		end)

		-- floors: what the slot's item gives now that the build would miss without it
		local floors = { }
		if req.resistances ~= false then
			for _, r in ipairs(FLOOR_RES) do
				local need = (num(base[r[1] .. "Resist"]) or 0) - (num(blank[r[1] .. "ResistTotal"]) or 0)
				if need >= 1 then
					floors[#floors + 1] = { stat = r[1] .. "Resist", id = r[2], label = r[3], min = math.ceil(need - 1e-9),
						why = string.format("%s %d%% now, %d%% without the item", r[3], num(base[r[1] .. "Resist"]) or 0, num(blank[r[1] .. "ResistTotal"]) or 0) }
				end
			end
		end
		if req.attributes ~= false then
			for _, a in ipairs(FLOOR_ATTR) do
				local needs, have, without = num(base["Req" .. a[1]]) or 0, num(base[a[1]]) or 0, num(blank[a[1]]) or 0
				if have >= needs and without < needs then
					floors[#floors + 1] = { stat = a[1], id = a[2], label = a[3], min = math.ceil(needs - without - 1e-9),
						why = string.format("gear and gems need %d %s; %d without the item", needs, a[3], without) }
				end
			end
		end

		local stats = { }
		for _, s in ipairs(shown) do stats[#stats + 1] = { stat = s, label = s == dps and "DPS" or labels[s] or s, weighted = false } end
		for _, st in ipairs(stats) do for _, w in ipairs(weights) do if w.stat == st.stat then st.weighted = true; st.weight = w.weight end end end
		return { ok = true, find = {
			slot = req.slot, base = (baseName:gsub(" %(.+%)$", "")), replaces = current and current.name or nil,
			category = queryStr, category_key = key, level = build.characterLevel,
			dps_skill = (function()
				local g = build.skillsTab.socketGroupList[build.mainSocketGroup]
				return g and (g.displayLabel or (g.gemList[1] and g.gemList[1].nameSpec)) or nil
			end)(),
			current = current and worth(base) or 0, current_changes = current and changes(base) or nil,
			-- the item as the game's Ctrl+C text: Rust reads its stats with the trade price check to
			-- give its weighted sum on the same weights (the search's minimum)
			current_text = current and ctx.itemView(slot, current).text or nil,
			stats = stats, dps_stat = dps, mods = mods, floors = floors, tested = tested, calcs = calcs,
			ms = math.floor((os.clock() - started) * 1000 + 0.5),
		} }
	end

	return { findBest = withMain }
end
