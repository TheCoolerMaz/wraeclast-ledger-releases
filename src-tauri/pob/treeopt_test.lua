-- Unit tests of treeopt.lua on synthetic graphs (no PoB): luajit treeopt_test.lua
-- (run from this directory, or pass the directory holding treeopt.lua as arg[1]).
-- Also run by `cargo test --lib tree` (skipped when luajit isn't installed).

local dir = arg and arg[1] or "."
package.path = dir .. "/?.lua;" .. package.path
local treeopt = require("treeopt")

local failures = 0
local function check(cond, msg)
	if not cond then failures = failures + 1; print("FAIL " .. msg) end
end

-- deterministic RNG (LCG), independent of the Lua version's math.random
local function rng(seed)
	local s = seed
	return function(n)
		s = (s * 1103515245 + 12345) % 2147483648
		return n and (s % n) + 1 or s / 2147483648
	end
end

local function addEdge(adj, a, b)
	adj[a] = adj[a] or { }; adj[b] = adj[b] or { }
	table.insert(adj[a], b); table.insert(adj[b], a)
end

-- a random connected graph: a spanning tree plus a few extra edges; node 0 = start
local function randomGraph(r, n, extra)
	local adj = { [0] = { } }
	for i = 1, n do addEdge(adj, i, r(i) - 1) end
	for _ = 1, extra do
		local a, b = r(n + 1) - 1, r(n + 1) - 1
		if a ~= b then addEdge(adj, a, b) end
	end
	return adj
end

local function additive(values)
	return function(S) local t = 0 for id in pairs(S) do t = t + (values[id] or 0) end return t end
end

-- S ∪ {start} ∪ fixed connected?
local function connected(P, S)
	local seen, queue, i = { [P.start] = true }, { P.start }, 1
	local function inTree(id) return id == P.start or (P.fixed and P.fixed[id]) or S[id] end
	while queue[i] do
		local id = queue[i]; i = i + 1
		for _, o in ipairs(P.adj[id] or { }) do
			if not seen[o] and inTree(o) then seen[o] = true; queue[#queue + 1] = o end
		end
	end
	for id in pairs(S) do if not seen[id] then return false end end
	for id in pairs(P.fixed or { }) do if not seen[id] then return false end end
	return true
end

local function count(s) local n = 0 for _ in pairs(s) do n = n + 1 end return n end

-- best connected set of at most `budget` nodes (containing start), by enumeration
local function bruteForce(adj, n, budget, f, required)
	local best = -math.huge
	local seen = { }
	local function key(S) local ids = { } for id in pairs(S) do ids[#ids + 1] = id end table.sort(ids) return table.concat(ids, ",") end
	local function rec(S, size)
		local k = key(S)
		if seen[k] then return end
		seen[k] = true
		local ok = true
		for id in pairs(required or { }) do if not S[id] then ok = false end end
		if ok then best = math.max(best, f(S)) end
		if size == budget then return end
		local frontier = { }
		for id in pairs(S) do for _, o in ipairs(adj[id]) do if not S[o] and o ~= 0 then frontier[o] = true end end end
		for _, o in ipairs(adj[0]) do if not S[o] then frontier[o] = true end end
		for o in pairs(frontier) do S[o] = true; rec(S, size + 1); S[o] = nil end
	end
	rec({ }, 0)
	return best
end

---------------------------------------------------------------------------------------------
-- 1. small random graphs with additive values: close to the enumerated optimum
do
	local ratioSum, exact, cases = 0, 0, 30
	for seed = 1, cases do
		local r = rng(seed)
		local n = 13
		local adj = randomGraph(r, n, 3)
		local values = { }
		for i = 1, n do values[i] = r(3) == 1 and -(r(5)) or r(10) - 1 end
		local budget = 5
		local f = additive(values)
		local res = treeopt.run({ adj = adj, start = 0, budget = budget, eval = f })
		check(res.set ~= nil, "seed " .. seed .. ": no result " .. tostring(res.error))
		if res.set then
			check(count(res.set) <= budget, "seed " .. seed .. ": over budget")
			check(connected({ adj = adj, start = 0 }, res.set), "seed " .. seed .. ": not connected")
			local opt = bruteForce(adj, n, budget, f)
			local got = f(res.set)
			check(math.abs(got - res.score) < 1e-9, "seed " .. seed .. ": score mismatch")
			ratioSum = ratioSum + (opt > 0 and got / opt or 1)
			if got >= opt - 1e-9 then exact = exact + 1 end
		end
	end
	print(string.format("random graphs: optimum reached in %d of %d, mean %.3f of optimum", exact, cases, ratioSum / cases))
	check(ratioSum / cases >= 0.95, "mean ratio to optimum below 0.95")
	check(exact >= cases * 0.7, "optimum reached in fewer than 70% of cases")
end

-- 2. a long road to a big node beats nearby small ones when it pays per point
do
	-- 0 - 1 - 2 - 3 - 4(=50) and 0 - 5(=3), 0 - 6(=3), 0 - 7(=3), 0 - 8(=3)
	local adj = { }
	addEdge(adj, 0, 1); addEdge(adj, 1, 2); addEdge(adj, 2, 3); addEdge(adj, 3, 4)
	for i = 5, 8 do addEdge(adj, 0, i) end
	local values = { [4] = 50, [5] = 3, [6] = 3, [7] = 3, [8] = 3 }
	local res = treeopt.run({ adj = adj, start = 0, budget = 4, eval = additive(values) })
	check(res.set and res.set[4], "far notable not taken")
	-- with budget 3 it can't reach it
	res = treeopt.run({ adj = adj, start = 0, budget = 3, eval = additive(values) })
	check(res.set and not res.set[4] and res.score == 9, "budget 3: expected the three small nodes")
end

-- 3. required nodes are always in and connected, fixed nodes stay connected and are free
do
	local r = rng(99)
	local n = 40
	local adj = randomGraph(r, n, 8)
	local values = { }
	for i = 1, n do values[i] = r(10) - 3 end
	local required = { [37] = true, [22] = true }
	local fixed = { [30] = true }
	local P = { adj = adj, start = 0, budget = 12, eval = additive(values), required = required, fixed = fixed }
	local res = treeopt.run(P)
	check(res.set ~= nil, "required: no result " .. tostring(res.error))
	if res.set then
		check(res.set[37] and res.set[22], "required node missing")
		check(not res.set[30], "fixed node counted in the set")
		check(count(res.set) <= 12, "required: over budget")
		check(connected(P, res.set), "required: not connected (with the fixed node)")
	end
	-- too small a budget for the required nodes
	local small = treeopt.run({ adj = adj, start = 0, budget = 1, eval = additive(values), required = required })
	check(small.error and small.needed and small.needed > 1, "expected a budget error for the required nodes")
	-- unreachable required node
	local adj2 = { [0] = { 1 }, [1] = { 0 }, [2] = { } }
	local bad = treeopt.run({ adj = adj2, start = 0, budget = 5, eval = additive({ }), required = { [2] = true } })
	check(bad.error ~= nil, "unreachable required node accepted")
end

-- 4. improve mode: from a poor tree of the same size to a better one, never worse
do
	local r = rng(7)
	local n = 60
	local adj = randomGraph(r, n, 10)
	local values = { }
	for i = 1, n do values[i] = r(10) - 2 end
	local f = additive(values)
	-- a poor start: the first 10 nodes reached by BFS ignoring values
	local initial, queue, i, seen = { }, { 0 }, 1, { [0] = true }
	while queue[i] and count(initial) < 10 do
		local id = queue[i]; i = i + 1
		for _, o in ipairs(adj[id]) do
			if not seen[o] and count(initial) < 10 then seen[o] = true; initial[o] = true; queue[#queue + 1] = o end
		end
	end
	local before = f(initial)
	local res = treeopt.run({ adj = adj, start = 0, budget = 10, eval = f, initial = initial })
	check(res.set and res.score >= before, "improve mode made it worse")
	check(res.set and count(res.set) <= 10, "improve mode over budget")
	check(res.set and connected({ adj = adj, start = 0 }, res.set), "improve mode result not connected")
	print(string.format("improve: %d → %d (%d evals, %d passes)", before, res.score or 0, res.evals or 0, res.passes or 0))
	check(res.score > before, "improve mode found nothing better on a poor start")
	-- improve with a budget below the start: pruned to fit
	local res2 = treeopt.run({ adj = adj, start = 0, budget = 6, eval = f, initial = initial })
	check(res2.set and count(res2.set) <= 6 and connected({ adj = adj, start = 0 }, res2.set), "prune to a smaller budget failed")
end

-- 5. stop: returns early with a valid set
do
	local r = rng(3)
	local n = 200
	local adj = randomGraph(r, n, 30)
	local values = { }
	for i = 1, n do values[i] = r(10) end
	local calls = 0
	local res = treeopt.run({ adj = adj, start = 0, budget = 40, eval = additive(values),
		stop = function() calls = calls + 1 return calls > 50 end })
	check(res.stopped == true, "stop not reported")
	check(res.set and connected({ adj = adj, start = 0 }, res.set) and count(res.set) <= 40, "stopped result invalid")
end

-- 6. shared keys: one single-node gain per key, so fewer evaluations
do
	local r = rng(11)
	local n = 120
	local adj = randomGraph(r, n, 20)
	local values = { }
	for i = 1, n do values[i] = (i % 4) + 1 end
	local a = treeopt.run({ adj = adj, start = 0, budget = 20, eval = additive(values) })
	local b = treeopt.run({ adj = adj, start = 0, budget = 20, eval = additive(values), key = function(id) return id % 4 end })
	check(a.set and b.set, "key run failed")
	print(string.format("shared keys: %d evals vs %d without, score %d vs %d", b.evals, a.evals, b.score, a.score))
	check(b.evals < a.evals, "shared keys didn't reduce evaluations")
	check(b.score >= a.score * 0.95, "shared keys lost score")
end

-- 7. scratch mode with a fixed node off the start: connected at a cost in points
do
	-- 0 - 1 - 2 - [3 fixed], 0 - 4(=10)
	local adj = { }
	addEdge(adj, 0, 1); addEdge(adj, 1, 2); addEdge(adj, 2, 3); addEdge(adj, 0, 4)
	local P = { adj = adj, start = 0, budget = 3, eval = additive({ [4] = 10 }), fixed = { [3] = true } }
	local res = treeopt.run(P)
	check(res.set and res.set[1] and res.set[2] and res.set[4] and connected(P, res.set), "fixed node not connected in scratch mode")
end

-- 8. improve from a tree cut in two (an avoided node removed from the graph): the far part goes
do
	-- 0 - 1 - 2 - 3 - 4, node 2 avoided (not in the graph); 0 - 5 - 6 worth 1 each
	local adj = { [0] = { 1, 5 }, [1] = { 0 }, [3] = { 4 }, [4] = { 3 }, [5] = { 0, 6 }, [6] = { 5 } }
	local P = { adj = adj, start = 0, budget = 4, eval = additive({ [1] = 1, [3] = 5, [4] = 5, [5] = 1, [6] = 1 }),
		initial = { [1] = true, [2] = true, [3] = true, [4] = true } }
	local res = treeopt.run(P)
	check(res.set and not res.set[2] and not res.set[3] and not res.set[4], "disconnected initial nodes kept")
	check(res.set and connected(P, res.set) and res.set[1] and res.set[5] and res.set[6], "cut tree not regrown")
end

-- 9. fixed nodes are ends, not bridges (PoB: normal points can't path through weapon-set points)
do
	-- 0 - [1 fixed] - 2(=10) ; 0 - 3 - 4 - 2 (the long way)
	local adj = { }
	addEdge(adj, 0, 1); addEdge(adj, 1, 2); addEdge(adj, 0, 3); addEdge(adj, 3, 4); addEdge(adj, 4, 2)
	local P = { adj = adj, start = 0, budget = 3, eval = additive({ [2] = 10 }), fixed = { [1] = true } }
	local res = treeopt.run(P)
	check(res.set and res.set[2] and res.set[3] and res.set[4], "path went through a fixed node")
	-- with only the fixed route, node 2 is unreachable: required → error, otherwise not taken
	local adj2 = { }
	addEdge(adj2, 0, 1); addEdge(adj2, 1, 2)
	local r2 = treeopt.run({ adj = adj2, start = 0, budget = 3, eval = additive({ [2] = 10 }), fixed = { [1] = true } })
	check(r2.set and not r2.set[2], "node behind a fixed node taken")
	local r3 = treeopt.run({ adj = adj2, start = 0, budget = 3, eval = additive({ }), fixed = { [1] = true }, required = { [2] = true } })
	check(r3.error ~= nil, "required node behind a fixed node accepted")
	-- fixed → fixed is fine: 0 - [1] - [5] both connected
	local adj3 = { }
	addEdge(adj3, 0, 1); addEdge(adj3, 1, 5)
	local r4 = treeopt.run({ adj = adj3, start = 0, budget = 2, eval = additive({ }), fixed = { [1] = true, [5] = true } })
	check(r4.set ~= nil, "fixed chain rejected: " .. tostring(r4.error))
end

-- 10. improve: a required node already in the tree keeps what's behind it
do
	-- 0 - 1 - 2 - 3 - … - 12, node 12 worth 100 (ten steps behind node 2: further than a grow step
	-- looks); 1 - 20 - 21 - … - 40 worth 1 each. The tree is 1 … 12.
	local adj = { }
	addEdge(adj, 0, 1)
	for i = 1, 11 do addEdge(adj, i, i + 1) end
	addEdge(adj, 1, 20)
	for i = 20, 39 do addEdge(adj, i, i + 1) end
	local values = { [12] = 100 }
	for i = 20, 40 do values[i] = 1 end
	local initial = { }
	for i = 1, 12 do initial[i] = true end
	for _, rework in ipairs({ false, true }) do
		local res = treeopt.run({ adj = adj, start = 0, budget = 12, eval = additive(values), initial = initial,
			required = { [2] = true }, rework = rework })
		check(res.set and res.set[12] and res.score == 100, "requiring a node of the tree dropped the branch behind it")
	end
end

-- 11. rework: leaf swaps can't give up a branch for a better one, cutting the branch can
do
	-- 0 - 1 - 2 - 3 - 4 - 5 worth 1 each (the tree); 0 - 10 - 11 - 12 - 13 - 14, only 14 worth 100
	local adj = { }
	addEdge(adj, 0, 1)
	for i = 1, 4 do addEdge(adj, i, i + 1) end
	addEdge(adj, 0, 10)
	for i = 10, 13 do addEdge(adj, i, i + 1) end
	local values = { [14] = 100 }
	for i = 1, 5 do values[i] = 1 end
	local initial = { }
	for i = 1, 5 do initial[i] = true end
	local P = { adj = adj, start = 0, budget = 5, eval = additive(values), initial = initial }
	P.rework = false
	local swaps = treeopt.run(P)
	P.rework = nil
	local res = treeopt.run(P)
	check(swaps.score == 5, "leaf swaps alone were expected to stay at 5, got " .. tostring(swaps.score))
	check(res.score == 100 and res.set[14] and connected(P, res.set) and count(res.set) <= 5, "rework didn't move to the better branch")
	check(res.reworkWins >= 1 and res.reworks >= 1, "rework rounds not reported")
	print(string.format("rework: %d → %d (%d rounds, %d kept)", swaps.score, res.score, res.reworks, res.reworkWins))
	-- a required node in the cut branch comes back
	P.required = { [3] = true }
	P.budget = 8
	local r2 = treeopt.run(P)
	check(r2.set and r2.set[3] and r2.set[14] and connected(P, r2.set) and count(r2.set) <= 8, "rework lost a required node")
end

-- 12. pair paths: a cluster worth taking only for its two notables together
do
	-- 0 - 1 - … - 10 worth 0.9 each; 0 - 20 - 21 - 22 - 23, then 23 - 24 and 23 - 25 worth 3 each.
	-- One notable alone pays 3 for 5 points (0.6 per point), both pay 6 for 6 (1.0)
	local adj = { }
	addEdge(adj, 0, 1)
	for i = 1, 9 do addEdge(adj, i, i + 1) end
	addEdge(adj, 0, 20)
	for i = 20, 22 do addEdge(adj, i, i + 1) end
	addEdge(adj, 23, 24); addEdge(adj, 23, 25)
	local values = { [24] = 3, [25] = 3 }
	for i = 1, 10 do values[i] = 0.9 end
	local P = { adj = adj, start = 0, budget = 6, eval = additive(values) }
	P.pairs = false
	local single = treeopt.run(P)
	P.pairs = nil
	local res = treeopt.run(P)
	check(math.abs(single.score - 5.4) < 1e-9, "without pairs the chain was expected (5.4), got " .. tostring(single.score))
	check(res.score == 6 and res.set[24] and res.set[25] and connected(P, res.set) and count(res.set) <= 6, "pair path didn't take both notables: " .. tostring(res.score))
	-- only targets may end a pair path: with the notables not targets, it's the chain again
	P.targets = { [5] = true, [6] = true }
	check(math.abs(treeopt.run(P).score - 5.4) < 1e-9, "a pair path ended on a non-target")
	print(string.format("pairs: %.1f → %.1f", single.score, res.score))
end

-- 13. free nodes (From Nothing's radius): taken without a connection, but nothing outside the radius
-- hangs off an unconnected one; refunding the travel to them in improve mode
do
	-- 0 - 1 (the jewel's socket, required); 0 - 2 - 3 - 4 - 5 - 6, 6 free worth 5, 6 - 7 worth 4
	-- (not free); 8 - 9 free (2 and 1), linked to nothing else; 0 - 10 - 11 - 12 worth 1.5, 1, 1
	local adj = { }
	addEdge(adj, 0, 1)
	addEdge(adj, 0, 2)
	for i = 2, 5 do addEdge(adj, i, i + 1) end
	addEdge(adj, 6, 7)
	addEdge(adj, 8, 9)
	addEdge(adj, 0, 10); addEdge(adj, 10, 11); addEdge(adj, 11, 12)
	local values = { [6] = 5, [7] = 4, [8] = 2, [9] = 1, [10] = 1.5, [11] = 1, [12] = 1 }
	local free = { [6] = true, [8] = true, [9] = true }
	-- every node connected to the start through allocated nodes, or free; unconnected free nodes
	-- are no roots
	local function valid(S)
		local seen, queue, i = { [0] = true }, { 0 }, 1
		while queue[i] do
			local id = queue[i]; i = i + 1
			for _, o in ipairs(adj[id] or { }) do
				if not seen[o] and S[o] then seen[o] = true; queue[#queue + 1] = o end
			end
		end
		for id in pairs(S) do if not seen[id] and not free[id] then return false end end
		return true
	end
	local function run(budget, initial)
		return treeopt.run({ adj = adj, start = 0, budget = budget, free = free, required = { [1] = true },
			initial = initial, eval = additive(values) })
	end
	local r3 = run(3)
	check(r3.score == 7 and r3.set[1] and r3.set[6] and r3.set[8] and not r3.set[7] and valid(r3.set),
		"free nodes, budget 3: expected socket + 6 + 8 (7), got " .. tostring(r3.score))
	local r7 = run(7, { [1] = true, [2] = true, [3] = true, [4] = true, [5] = true, [6] = true, [7] = true })
	check(math.abs(r7.score - 11.5) < 1e-9 and not r7.set[7] and not r7.set[2] and valid(r7.set) and count(r7.set) <= 7,
		"free nodes, improve at 7: expected the travel refunded (11.5), got " .. tostring(r7.score))
	local r12 = run(12)
	check(math.abs(r12.score - 15.5) < 1e-9 and r12.set[7] and r12.set[5] and valid(r12.set),
		"free nodes, budget 12: expected 7 through a connected path (15.5), got " .. tostring(r12.score))
	-- without free nodes the same graph can't reach 8 / 9 at all
	local plain = treeopt.run({ adj = adj, start = 0, budget = 7, required = { [1] = true }, eval = additive(values) })
	check(not plain.set[8] and not plain.set[9] and connected({ adj = adj, start = 0 }, plain.set), "unconnected nodes taken without free")
	print(string.format("free nodes: budget 3 %.1f, improve at 7 %.1f (from 9), budget 12 %.1f; connected only at 7 %.1f",
		r3.score, r7.score, r12.score, plain.score))
end

-- 14. an eval that refresh changes (the attribute option added nodes take): scores memoised under an
-- earlier option aren't reused, so the reported score is the final set's under the final option
do
	-- a star of 8 nodes off the start; refresh flips the option, which changes every node's worth
	local adj = { }
	for i = 1, 8 do addEdge(adj, 0, i) end
	local mode = 1
	local worth = { { 1, 2, 3, 4, 5, 6, 7, 8 }, { 8, 7, 6, 5, 4, 3, 2, 1 } }
	local function eval(S) local t = 0 for id in pairs(S) do t = t + worth[mode][id] end return t end
	local res = treeopt.run({ adj = adj, start = 0, budget = 4, eval = eval, refreshEvery = 1,
		refresh = function() mode = 3 - mode end, salt = function() return mode end })
	check(math.abs(res.score - eval(res.set)) < 1e-9,
		string.format("stale score: reported %.1f, the set is worth %.1f under the final option", res.score, eval(res.set)))
	print(string.format("changing option: reported %.1f = %.1f", res.score, eval(res.set)))
end

-- 15. rework keeps a cut whose improve step moved: each has its own trail of sets it left
do
	-- 0 - 1 (worth 0, the tree), 0 - 20 worth 9, 0 - 10 - 11 - 12 with 12 worth 30; budget 3.
	-- From {1}: grow takes 20 (12 is 3 away, 2 points left) and leaf swaps can't leave {1, 20}.
	-- Cutting 1 leaves {20} with nothing in reach; its improve drops 20 and regrows 10 - 11 - 12
	local adj = { }
	addEdge(adj, 0, 1); addEdge(adj, 0, 20); addEdge(adj, 0, 10); addEdge(adj, 10, 11); addEdge(adj, 11, 12)
	local values = { [20] = 9, [12] = 30 }
	local P = { adj = adj, start = 0, budget = 3, eval = additive(values), initial = { [1] = true }, rework = false }
	local swaps = treeopt.run(P)
	P.rework = nil
	local res = treeopt.run(P)
	check(swaps.score == 9, "leaf swaps alone were expected to stay at 9, got " .. tostring(swaps.score))
	check(res.score == 30 and res.set[12] and res.reworkWins >= 1,
		string.format("rework turned down a cut whose improve moved: %s (%d kept)", tostring(res.score), res.reworkWins or 0))
	print(string.format("rework after improve: %d → %d (%d kept)", swaps.score, res.score, res.reworkWins))
end

-- 16. order: a result's added nodes as moves, best gain per point first, through the result only
do
	-- 0 - 1 (the tree); 1 - 2 - 3 with 3 worth 10 (5 per point); 0 - 4 worth 3; 0 - 5 - 6 with 6 worth 1;
	-- 7 (free) worth 4; 0 - 8 worth 100 isn't in the target
	local adj = { }
	addEdge(adj, 0, 1); addEdge(adj, 1, 2); addEdge(adj, 2, 3); addEdge(adj, 0, 4); addEdge(adj, 0, 5); addEdge(adj, 5, 6)
	addEdge(adj, 0, 8); adj[7] = { }
	local values = { [3] = 10, [4] = 3, [6] = 1, [7] = 4, [8] = 100 }
	local target = { [1] = true, [2] = true, [3] = true, [4] = true, [5] = true, [6] = true, [7] = true }
	local r = treeopt.order({ adj = adj, start = 0, free = { [7] = true }, eval = additive(values), initial = { [1] = true }, target = target })
	check(not r.error, "order: " .. tostring(r.error))
	local got = { }
	for _, s in ipairs(r.steps or { }) do got[#got + 1] = table.concat(s.nodes, "-") end
	local want = "2-3,7,4,5-6"
	check(table.concat(got, ",") == want, "order: got " .. table.concat(got, ",") .. ", want " .. want)
	check(r.steps[#r.steps].score == 18, "order: last step's score isn't the target's")
	-- kept nodes that only connect through added ones: refused
	local bad = treeopt.order({ adj = adj, start = 0, eval = additive(values), initial = { [3] = true }, target = target })
	check(bad.error ~= nil, "order: a disconnected kept node wasn't refused")
	print("order: " .. table.concat(got, ", "))
end

-- 17. weapon sets: a set-1 node can't hang off a set-2 node (PoB's CanPathThroughAllocMode)
do
	-- 0 - 1(A) - 10(set 1) - 20(set 2) - 2(B) - 0; 0 - 3 worth 1; budget 2, A and B allocated
	local adj = { [0] = { } }
	addEdge(adj, 0, 1); addEdge(adj, 1, 10); addEdge(adj, 10, 20); addEdge(adj, 20, 2); addEdge(adj, 0, 2); addEdge(adj, 0, 3)
	local r = treeopt.run({ adj = adj, start = 0, fixed = { [10] = 1, [20] = 2 }, budget = 2, initial = { [1] = true, [2] = true }, eval = additive({ [3] = 1 }) })
	check(r.set[1] == true, "weapon sets: A refunded though it holds the set-1 node (set 2 isn't a bridge for it)")
end

-- 18. a refresh that changes the option doesn't lose the best tree held: {1} scores 10
-- under option 1, 1 under option 2; the first refresh switches to 2; {2} scores 5
do
	local adj = { [0] = { 1, 2, 3 }, [1] = { 0 }, [2] = { 0 }, [3] = { 0 } }
	local X = 1
	local function eval(S)
		if S[1] then return X == 1 and 10 or 1 end
		if S[2] then return 5 end
		return 0
	end
	local r = treeopt.run({ adj = adj, start = 0, budget = 1, initial = { [1] = true }, eval = eval, salt = function() return X end, refresh = function() X = 2 end })
	check(r.set[1] == true, "refresh: ended on a tree below the best one held")
end

-- 19. rework in batches (P.parallel, as worker processes do it): a worker = another run from the cut
-- set without rework; the same results as one at a time, and a worker that gives nothing back is
-- regrown here
do
	local function worker(P)
		return function(sets)
			local out = { }
			for i, T in ipairs(sets) do
				local Q = { }
				for k, v in pairs(P) do Q[k] = v end
				Q.initial, Q.rework, Q.parallel, Q.progress = T, false, nil, nil
				out[i] = treeopt.run(Q).set
			end
			return out
		end
	end
	-- test 11's graph (5 → 100 by cutting the chain) and test 15's (9 → 30 after an improve)
	local adj = { }
	addEdge(adj, 0, 1); for i = 1, 4 do addEdge(adj, i, i + 1) end
	addEdge(adj, 0, 10); for i = 10, 13 do addEdge(adj, i, i + 1) end
	local values = { [14] = 100 }
	for i = 1, 5 do values[i] = 1 end
	local initial = { }
	for i = 1, 5 do initial[i] = true end
	local P = { adj = adj, start = 0, budget = 5, eval = additive(values), initial = initial }
	local one = treeopt.run(P)
	P.parallel, P.parallelN = worker(P), 3
	local par = treeopt.run(P)
	check(par.score == one.score and par.score == 100, "parallel rework: " .. tostring(par.score) .. " vs " .. tostring(one.score))
	P.parallel = function(sets) return { } end -- workers give nothing: regrown here
	local none = treeopt.run(P)
	check(none.score == 100, "parallel rework without results: " .. tostring(none.score))
	local adj2 = { }
	addEdge(adj2, 0, 1); addEdge(adj2, 0, 20); addEdge(adj2, 0, 10); addEdge(adj2, 10, 11); addEdge(adj2, 11, 12)
	local P2 = { adj = adj2, start = 0, budget = 3, eval = additive({ [20] = 9, [12] = 30 }), initial = { [1] = true } }
	P2.parallel, P2.parallelN = worker(P2), 2
	check(treeopt.run(P2).score == 30, "parallel rework after improve")
	print(string.format("parallel rework: %d = %d (one at a time), %d with no results", par.score, one.score, none.score))
end

if failures > 0 then
	print(failures .. " failure(s)")
	os.exit(1)
end
print("treeopt tests OK")
