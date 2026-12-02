-- Passive tree search, independent of PoB: a graph, a scoring function and a budget in, the best
-- allocation found out. The sidecar (sidecar.lua, cmd "optimise") supplies PoB's calculation as
-- `eval`; treeopt_test.lua drives it with synthetic graphs under plain luajit.
--
-- Problem P:
--   adj[id]      = list of neighbour ids (only nodes the search may use, plus `start` and fixed)
--   start        = the class start id (always allocated)
--   fixed[id]    = nodes that stay allocated, cost no points and must stay connected (weapon-set
--                  points); fixed nodes the search can't reach are ignored for connectivity. Like
--                  PoB's weapon-set points they are ends, not bridges: a path may reach a fixed
--                  node and go on to other fixed nodes of its set, but never from a fixed node to
--                  a non-fixed one or another set's (PassiveSpec:CanPathThroughAllocMode). The value
--                  is the node's weapon set (any truthy value: one set); "root" = an item-granted
--                  socket, which paths may leave in any direction.
--   free[id]     = nodes that may be allocated without a connection (in the radius of a jewel that
--                  allows it: From Nothing's keystone radius, Intuitive Leap-likes; the jewel's socket
--                  must be required). Like PoB, an unconnected free node is no root: a path never
--                  starts from one, so nothing outside the radius hangs off it (PassiveSpec's
--                  intuitiveLeapLikesAffecting). Optional
--   required[id] = nodes the result must contain (connected to the start, or free)
--   budget       = points the result may hold (fixed nodes not counted)
--   initial      = set to start from ("improve"), or nil ("scratch": the start plus the shortest
--                  connection of required and fixed nodes)
--   eval(S)      = score of allocation S (a set of ids, fixed and start excluded); higher is better
--   key(id)      = nodes with the same key have the same effect (PoB's modKey), so one single-node
--                  gain serves them all (optional)
--   refresh(S)   = called before single-node gains are recomputed (optional); it may change what
--                  eval returns (the attribute option added nodes take)
--   salt()       = what eval depends on besides S (that option), part of the memo key (optional):
--                  a set scored under another option is scored again
--   progress(t)  = {phase, points, budget, score, evals, seconds} now and then (optional)
--   stop()       = true to stop early and return the best so far (optional)
--   clock()      = seconds (optional, default os.clock)
-- Options (in P): depth (8) = longest path considered per step, shortlist (12) = paths per step
-- scored exactly, refreshEvery (15) = points between single-node gain refreshes, tries (6) =
-- lowest-loss leaves tried per improvement pass, rework (true) = the branch rework below, pairs
-- (true) = pair paths in each grow step, pairTargets (8) = targets they're built from,
-- pairShortlist (4) = pair paths per step scored exactly; targets[id] = nodes pair paths may end
-- on (optional, default any).
--
-- Method: connect required (and fixed) nodes by repeated shortest paths; grow by the path with the
-- best exact gain per point among a shortlist ranked by cached single-node gains (a path's
-- estimate = the sum of its nodes' gains ÷ its length, ending on a node with a positive gain),
-- plus the best few pair paths (two targets in one move: see pairPaths);
-- then improve: drop a low-loss leaf (and the travel nodes left hanging), regrow, keep it if the
-- score rises; repeat until a pass finds nothing. Then rework: cut one node and the whole branch
-- behind it, regrow and improve, keep the result if it scores higher and start over; largest
-- branches first, until no cut helps (or the time runs out). Leaf swaps move one point at a time,
-- so they can't give up a branch for a better one elsewhere: on a real build improve alone stops
-- at 929 DPS where the same 57 points reach 1,222. Greedy + local search: no
-- optimality guarantee.

local M = { }

local function copy(s) local t = { } for k in pairs(s) do t[k] = true end return t end
local function count(s) local n = 0 for _ in pairs(s) do n = n + 1 end return n end

function M.run(P)
	local clock = P.clock or os.clock
	local t0 = clock()
	local depthMax = P.depth or 8
	local shortlist = P.shortlist or 12
	local refreshEvery = P.refreshEvery or 15
	local pairTargets = P.pairTargets or 8
	local pairShortlist = P.pairs == false and 0 or (P.pairShortlist or 4)
	local tries = P.tries or 6
	local fixed, required, start, adj = P.fixed or { }, P.required or { }, P.start, P.adj
	local free = P.free or { }
	local key = P.key or function(id) return id end
	local EPS = 1e-9

	local stopped = false
	local function shouldStop()
		if not stopped and P.stop and P.stop() then stopped = true end
		return stopped
	end

	-- exact scores, memoised by the sorted id list
	local memo, evals = { }, 0
	local function setKey(S)
		local ids = { }
		for id in pairs(S) do ids[#ids + 1] = id end
		table.sort(ids)
		return table.concat(ids, ",")
	end
	local salt = P.salt
	-- trails of sets a search has moved through: never back to one, so a refresh swinging the option
	-- back and forth can't make it cycle. Each improve call keeps its own, and rework one for the
	-- trees it keeps: a shared one would hold every set the improve inside a cut had moved through,
	-- so rework would turn down any cut whose improve moved at all
	local function fresh(trail, T) return not trail[setKey(T)] end
	-- the best tree held so far, as scored when it was held: a refresh can change the option S is
	-- scored under, after which a T beating S's new score may still score below S's best.
	-- The run ends on it if nothing it moved to scores higher; the caller re-picks the option for it.
	local best = { score = -math.huge, set = nil }
	local remember
	local function accept(trail, T) trail[setKey(T)] = true remember(T) end
	local function score(S)
		local k = setKey(S)
		if salt then k = k .. "|" .. tostring(salt()) end
		local v = memo[k]
		if v == nil then
			v = P.eval(S)
			memo[k] = v
			evals = evals + 1
		end
		return v
	end
	remember = function(T)
		local v = score(T)
		if v > best.score then
			best.score = v
			best.set = { }
			for id in pairs(T) do best.set[id] = true end
		end
	end

	local lastProgress = -1
	local function progress(phase, S, force)
		if not P.progress then return end
		local now = clock()
		if force or now - lastProgress >= 0.5 then
			lastProgress = now
			P.progress({ phase = phase, points = count(S), budget = P.budget, score = score(S), evals = evals, seconds = now - t0, mem_mb = collectgarbage("count") / 1024 })
		end
	end

	local function inTree(S, id) return id == start or fixed[id] or S[id] end
	-- may a path step from a to b? out of a fixed (weapon-set) node only into one of the same set
	-- (PoB's CanPathThroughAllocMode: PoB drops a path from set 1 into set 2)
	local function step(a, b) return not fixed[a] or fixed[a] == fixed[b] or fixed[a] == "root" end

	-- an allocated node may stay: connected to the start (in comp), or free
	local function holds(comp, id) return comp[id] or free[id] end

	-- nodes connected to the start through allocated nodes
	local function component(S, without)
		local seen, queue, i = { [start] = true }, { start }, 1
		while queue[i] do
			local id = queue[i]; i = i + 1
			for _, o in ipairs(adj[id] or { }) do
				if not seen[o] and o ~= without and inTree(S, o) and step(id, o) then
					seen[o] = true
					queue[#queue + 1] = o
				end
			end
		end
		return seen
	end

	-- fixed nodes that must stay connected: the ones reachable at all
	local mustFixed = { }
	do
		local seen, queue, i = { [start] = true }, { start }, 1
		while queue[i] do
			local id = queue[i]; i = i + 1
			for _, o in ipairs(adj[id] or { }) do
				if not seen[o] and step(id, o) then seen[o] = true; queue[#queue + 1] = o end
			end
		end
		for id in pairs(fixed) do if seen[id] then mustFixed[id] = true end end
		for id in pairs(required) do
			if not seen[id] and not free[id] then return { error = "required node " .. tostring(id) .. " can't be reached from the class start" } end
		end
	end

	-- BFS outward from the start's component over unallocated nodes; prev gives each node's path.
	-- A free node not yet allocated is also one point away on its own (direct[v]: its path is just
	-- itself); prev still holds its connected path, which the nodes beyond it go through
	local function bfs(S, maxDepth)
		local comp = component(S)
		local dist, prev, queue, i = { }, { }, { }, 1
		for id in pairs(comp) do dist[id] = 0; queue[#queue + 1] = id end
		while queue[i] do
			local id = queue[i]; i = i + 1
			local d = dist[id]
			if d < maxDepth then
				for _, o in ipairs(adj[id] or { }) do
					if dist[o] == nil and step(id, o) then
						if comp[o] == nil and inTree(S, o) then
							-- an allocated node outside the component (scratch fixed nodes): reaching
							-- it connects it at no extra cost beyond the path
							dist[o] = d
						else
							dist[o] = d + 1
						end
						prev[o] = id
						queue[#queue + 1] = o
					end
				end
			end
		end
		local direct = { }
		if maxDepth >= 1 then
			for v in pairs(free) do
				if not inTree(S, v) and adj[v] and (dist[v] == nil or dist[v] > 1) then
					if dist[v] == nil then dist[v] = 1 end
					direct[v] = true
				end
			end
		end
		return dist, prev, comp, direct
	end

	local function pathTo(S, prev, comp, v, direct)
		if direct and direct[v] then return { v } end
		local p, id = { }, v
		while id and not comp[id] do
			if not inTree(S, id) then p[#p + 1] = id end
			id = prev[id]
		end
		return p
	end

	-- connect every required node (added to S) and fixed node to the start
	local function connect(S)
		while true do
			local comp = component(S)
			local missing = false
			local function need(id) return not comp[id] and not (free[id] and S[id]) end
			for id in pairs(required) do if need(id) then missing = true break end end
			if not missing then for id in pairs(mustFixed) do if not comp[id] then missing = true break end end end
			if not missing then return true end
			local dist, prev, c2, direct = bfs(S, math.huge)
			local best, bd
			local function consider(id)
				if need(id) and dist[id] and (not bd or dist[id] < bd) then best, bd = id, dist[id] end
			end
			for id in pairs(required) do consider(id) end
			for id in pairs(mustFixed) do if not comp[id] and dist[id] and (not bd or dist[id] < bd) then best, bd = id, dist[id] end end
			if not best then return false end
			for _, id in ipairs(pathTo(S, prev, c2, best, direct)) do S[id] = true end
		end
	end

	-- v can go: not required, and the rest stays connected without it
	local function canRemove(S, v)
		if required[v] or not S[v] then return false end
		local comp = component(S, v)
		for id in pairs(S) do if id ~= v and not holds(comp, id) then return false end end
		for id in pairs(mustFixed) do if not comp[id] then return false end end
		return true
	end

	local function removable(S)
		local out = { }
		for v in pairs(S) do if canRemove(S, v) then out[#out + 1] = v end end
		table.sort(out)
		return out
	end

	-- single-node gains vs the allocation they were computed on
	local gain, sinceRefresh = { }, math.huge
	local function refresh(S)
		if P.refresh then P.refresh(S) end
		gain = { }
		local base = score(S)
		local dist = bfs(S, depthMax)
		local ids = { }
		for id, d in pairs(dist) do if d > 0 and not inTree(S, id) then ids[#ids + 1] = id end end
		table.sort(ids)
		for _, id in ipairs(ids) do
			if shouldStop() then break end
			local k = key(id)
			if gain[k] == nil then
				S[id] = true
				gain[k] = score(S) - base
				S[id] = nil
				progress("gains", S)
			end
		end
		sinceRefresh = 0
	end

	-- pair paths: two targets reached in one move, the second by the shortest path from the tree
	-- plus the first one's path. Targets = the candidates with the largest single gains (among
	-- P.targets when given: notables and keystones), so a cluster worth taking only for two of its
	-- notables together, each too far to pay for its travel alone, still gets scored. Ranked like
	-- single paths (sum of single gains ÷ length); per unordered pair the shorter union is kept
	local function pairPaths(S, cands, left)
		local tg = { }
		for _, c in ipairs(cands) do if not P.targets or P.targets[c.v] then tg[#tg + 1] = c end end
		table.sort(tg, function(a, b)
			local ga, gb = gain[key(a.v)], gain[key(b.v)]
			if ga ~= gb then return ga > gb end
			return a.v < b.v
		end)
		local n = math.min(pairTargets, #tg)
		local byPair = { }
		for i = 1, n do
			local a = tg[i]
			local left2 = left - #a.path
			if left2 >= 1 then
				local S2 = copy(S)
				for _, u in ipairs(a.path) do S2[u] = true end
				local dist2, prev2, comp2, direct2 = bfs(S2, math.min(depthMax, left2))
				for j = 1, n do
					local b = tg[j]
					if j ~= i and not S2[b.v] and dist2[b.v] then
						local p2 = pathTo(S2, prev2, comp2, b.v, direct2)
						if #p2 > 0 and #p2 <= left2 then
							local path, sum = { }, 0
							for _, u in ipairs(a.path) do path[#path + 1] = u end
							for _, u in ipairs(p2) do path[#path + 1] = u end
							for _, u in ipairs(path) do sum = sum + (gain[key(u)] or 0) end
							local lo, hi = a.v, b.v
							if hi < lo then lo, hi = hi, lo end
							local k = tostring(lo) .. "," .. tostring(hi)
							local old = byPair[k]
							if not old or #path < #old.path then byPair[k] = { v = lo, w = hi, path = path, est = sum / #path } end
						end
					end
				end
			end
		end
		local out = { }
		for _, c in pairs(byPair) do out[#out + 1] = c end
		table.sort(out, function(a, b)
			if a.est ~= b.est then return a.est > b.est end
			if a.v ~= b.v then return a.v < b.v end
			return a.w < b.w
		end)
		return out
	end

	-- add the best path by exact gain per point until the budget is spent or nothing gains
	local function grow(S, phase)
		while count(S) < P.budget and not shouldStop() do
			if sinceRefresh >= refreshEvery then refresh(S) end
			if shouldStop() then break end
			local left = P.budget - count(S)
			local dist, prev, comp, direct = bfs(S, math.min(depthMax, left))
			local cands = { }
			for v, d in pairs(dist) do
				if d > 0 and not inTree(S, v) then
					local gv = gain[key(v)]
					if gv and gv > EPS then
						local p = pathTo(S, prev, comp, v, direct)
						if #p > 0 and #p <= left then
							local sum = 0
							for _, u in ipairs(p) do sum = sum + (gain[key(u)] or 0) end
							cands[#cands + 1] = { v = v, path = p, est = sum / #p }
						end
					end
				end
			end
			table.sort(cands, function(a, b) if a.est ~= b.est then return a.est > b.est end return a.v < b.v end)
			local list = { }
			for i = 1, math.min(shortlist, #cands) do list[#list + 1] = cands[i] end
			if pairShortlist > 0 then
				local pairs_ = pairPaths(S, cands, left)
				for i = 1, math.min(pairShortlist, #pairs_) do list[#list + 1] = pairs_[i] end
			end
			local base = score(S)
			local best, bestRate
			for i = 1, #list do
				local c = list[i]
				for _, u in ipairs(c.path) do S[u] = true end
				local g = score(S) - base
				for _, u in ipairs(c.path) do S[u] = nil end
				if #c.path == 1 then gain[key(c.v)] = g end
				local rate = g / #c.path
				if rate > EPS and (not bestRate or rate > bestRate) then best, bestRate = c, rate end
				if shouldStop() then break end
			end
			if not best then
				-- nothing on the shortlist gains: refresh once before giving up
				if sinceRefresh == 0 then break end
				refresh(S)
			else
				for _, u in ipairs(best.path) do S[u] = true end
				sinceRefresh = sinceRefresh + #best.path
				progress(phase, S)
			end
		end
	end

	-- drop lowest-loss leaves until within budget
	local function prune(S)
		while count(S) > P.budget do
			local base, bestV, bestLoss = score(S)
			for _, v in ipairs(removable(S)) do
				S[v] = nil
				local loss = base - score(S)
				S[v] = true
				if not bestLoss or loss < bestLoss then bestV, bestLoss = v, loss end
			end
			if not bestV then return false end
			S[bestV] = nil
		end
		return true
	end

	local function improve(S)
		local passes = 0
		local trail = { }
		while not shouldStop() do
			passes = passes + 1
			local cur = score(S)
			local leaves = { }
			for _, v in ipairs(removable(S)) do
				S[v] = nil
				leaves[#leaves + 1] = { v = v, loss = cur - score(S) }
				S[v] = true
				if shouldStop() then break end
			end
			table.sort(leaves, function(a, b) if a.loss ~= b.loss then return a.loss < b.loss end return a.v < b.v end)
			local improved = false
			for i = 1, math.min(tries, #leaves) do
				if shouldStop() then break end
				local T = copy(S)
				T[leaves[i].v] = nil
				-- travel nodes left hanging: walk back from the dropped leaf while the next node is a
				-- leaf now and worth nothing
				local last = leaves[i].v
				for _ = 1, 12 do
					local base, drop = score(T)
					for _, u in ipairs(adj[last] or { }) do
						if canRemove(T, u) then
							T[u] = nil
							local loss = base - score(T)
							T[u] = true
							if loss <= EPS then drop = u break end
						end
					end
					if not drop then break end
					T[drop] = nil
					last = drop
				end
				grow(T, "improve")
				-- S scored again: grow may have refreshed, changing what a score means
				if score(T) > score(S) + EPS and fresh(trail, T) then
					accept(trail, S); accept(trail, T)
					for k in pairs(S) do S[k] = nil end
					for k in pairs(T) do S[k] = true end
					improved = true
					progress("improve", S, true)
					break
				end
			end
			if not improved then break end
		end
		return passes
	end

	-- cut one node and the branch behind it, regrow, improve; keep the result if it scores higher and
	-- start over from it. Largest branches first. Ends when no cut of the current tree helps.
	local function rework(S)
		local rounds, wins, tried, trail = 0, 0, { }, { }
		while not shouldStop() do
			local base = score(S)
			local cuts = { }
			for v in pairs(S) do
				if not required[v] then
					local comp = component(S, v)
					local T, n = { }, 0
					for id in pairs(S) do
						if id ~= v and holds(comp, id) then T[id] = true else n = n + 1 end
					end
					cuts[#cuts + 1] = { v = v, set = T, size = n }
				end
			end
			-- largest branches first (cheapest branches per point first wins small early, then sticks:
			-- 0.924 vs 1.048 at 115 points in 900 s)
			table.sort(cuts, function(a, b) if a.size ~= b.size then return a.size > b.size end return a.v < b.v end)
			local improved = false
			-- the regrow of one cut: fresh single-node gains for the cut tree (the cache has none for
			-- nodes that were allocated; reusing it and adding only the cut nodes' gains is faster but
			-- ends lower: 3.699 vs 3.741 at 115 points), grow, leaf swaps
			local function regrow(T)
				sinceRefresh = math.huge
				grow(T, "rework")
				improve(T)
				return T
			end
			local function take(T)
				if score(T) > score(S) + EPS and fresh(trail, T) then
					accept(trail, S); accept(trail, T)
					for id in pairs(S) do S[id] = nil end
					for id in pairs(T) do S[id] = true end
					wins = wins + 1
					improved = true
					progress("rework", S, true)
					return true
				end
				return false
			end
			-- the cuts worth regrowing, in order: not tried on this tree's sets before, and with the
			-- required nodes that were behind the cut back by the shortest path within the budget
			local ci = 1
			local function nextCut()
				while cuts[ci] do
					local T = cuts[ci].set
					ci = ci + 1
					local k = setKey(T)
					if not tried[k] then
						tried[k] = true
						if connect(T) and count(T) <= P.budget then return T, k end
					end
				end
				return nil
			end
			if P.parallel then
				-- several cuts at a time, regrown by worker processes (P.parallel(sets) → the regrown
				-- sets in the same order, nil where a worker gave none: regrown here); the first that
				-- beats the tree, in the same order as one at a time, is kept
				while not improved and not shouldStop() do
					local batch, keys = { }, { }
					for _ = 1, P.parallelN or 2 do
						local T, k = nextCut()
						if not T then break end
						batch[#batch + 1], keys[#batch + 1] = T, k
					end
					if #batch == 0 then break end
					rounds = rounds + #batch
					local got = P.parallel(batch) or { }
					for i, T in ipairs(batch) do
						-- a worker's set is scored even after a stop (its best so far); one it didn't
						-- return is regrown here only while the run goes on
						local R = got[i]
						if not R and not shouldStop() then R = regrow(T) end
						if R and take(R) then
							-- the cuts after the winner were never compared, as one at a time they'd not
							-- have been tried: free to try again on the new tree
							for j = i + 1, #batch do tried[keys[j]] = nil end
							break
						end
					end
					progress("rework", S)
				end
			else
				while not improved and not shouldStop() do
					local T = nextCut()
					if not T then break end
					rounds = rounds + 1
					take(regrow(T))
				end
			end
			if not improved then break end
		end
		return rounds, wins
	end

	local S
	if P.initial then
		S = { }
		for id in pairs(P.initial) do if not fixed[id] and id ~= start then S[id] = true end end
	else
		S = { }
	end
	-- nodes of the initial tree cut off from the start (an avoided node in between, or a node the
	-- graph doesn't have) go; grow refills the points. Required nodes already in the tree stay where
	-- they are, with what's behind them
	do
		local comp = component(S)
		for id in pairs(S) do if not holds(comp, id) or not adj[id] then S[id] = nil end end
	end
	if not connect(S) then return { error = "required nodes can't all be connected to the class start" } end
	local needed = count(S)
	if not P.initial and needed > P.budget then
		return { error = string.format("the required nodes need %d points, the budget is %d", needed, P.budget), needed = needed }
	end
	if count(S) > P.budget and not prune(S) then
		return { error = string.format("the required nodes need %d points, the budget is %d", count(S), P.budget), needed = count(S) }
	end
	progress("connect", S, true)
	grow(S, "grow")
	remember(S)
	local passes = improve(S)
	local rounds, wins = 0, 0
	if P.rework ~= false then rounds, wins = rework(S) end
	remember(S)
	if best.set and best.score > score(S) + EPS then
		for id in pairs(S) do S[id] = nil end
		for id in pairs(best.set) do S[id] = true end
	end
	progress("done", S, true)
	return {
		set = S, score = score(S), points = count(S), unspent = P.budget - count(S), evals = evals,
		seconds = clock() - t0, stopped = stopped, passes = passes, connectPoints = needed,
		reworks = rounds, reworkWins = wins,
	}
end

-- The order to take a result's added nodes in, one move (a path) at a time, as levelling does:
-- from P.initial (the nodes kept, connected to the start), each move is the path into the rest of
-- P.target, through target nodes only, with the best exact gain per point (ties: the shorter, then
-- the lower id); a free node in the target is a move of its own. P = adj, start, fixed, free, eval,
-- initial, target (as in M.run; target ⊇ initial). Returns { steps = { { nodes, score } … } } in
-- order, each score that of everything up to it, or { error } when the kept nodes don't connect or
-- a target node can't be reached through the target.
function M.order(P)
	local adj, start, fixed, free = P.adj, P.start, P.fixed or { }, P.free or { }
	local S, left = copy(P.initial), { }
	for id in pairs(P.target) do if not S[id] then left[id] = true end end
	local function inTree(id) return id == start or fixed[id] or S[id] end
	local function step(a, b) return not fixed[a] or fixed[a] == fixed[b] or fixed[a] == "root" end
	local function component()
		local seen, queue, i = { [start] = true }, { start }, 1
		while queue[i] do
			local id = queue[i]; i = i + 1
			for _, o in ipairs(adj[id] or { }) do
				if not seen[o] and inTree(o) and step(id, o) then seen[o] = true; queue[#queue + 1] = o end
			end
		end
		return seen
	end
	do
		local comp = component()
		for id in pairs(S) do
			if not comp[id] and not free[id] then return { error = "the kept nodes don't connect to the class start without the added ones" } end
		end
	end
	local steps = { }
	while next(left) do
		if P.stop and P.stop() then break end
		local comp = component()
		local prev, queue, i = { }, { }, 1
		for id in pairs(comp) do queue[#queue + 1] = id end
		table.sort(queue)
		local reached = { }
		while queue[i] do
			local id = queue[i]; i = i + 1
			for _, o in ipairs(adj[id] or { }) do
				if left[o] and not reached[o] and step(id, o) then reached[o] = true; prev[o] = id; queue[#queue + 1] = o end
			end
		end
		local cands = { }
		for v in pairs(left) do
			if reached[v] then
				local p, id = { }, v
				while id and not comp[id] do p[#p + 1] = id; id = prev[id] end
				cands[#cands + 1] = p
			end
			if free[v] and not (reached[v] and #cands[#cands] == 1) then cands[#cands + 1] = { v } end
		end
		if #cands == 0 then
			local ids = { }
			for v in pairs(left) do ids[#ids + 1] = tostring(v) end
			table.sort(ids)
			return { steps = steps, error = "nodes " .. table.concat(ids, ", ") .. " can't be reached through the result" }
		end
		local base = P.eval(S)
		local best, bestRate, bestScore
		for _, p in ipairs(cands) do
			for _, u in ipairs(p) do S[u] = true end
			local sc = P.eval(S)
			for _, u in ipairs(p) do S[u] = nil end
			local rate = (sc - base) / #p
			local better = not best or rate > bestRate + 1e-12
				or (math.abs(rate - bestRate) <= 1e-12 and (#p < #best or (#p == #best and p[1] < best[1])))
			if better then best, bestRate, bestScore = p, rate, sc end
		end
		-- nodes in the order they're taken (nearest the tree first)
		local nodes = { }
		for k = #best, 1, -1 do nodes[#nodes + 1] = best[k]; S[best[k]] = true; left[best[k]] = nil end
		steps[#steps + 1] = { nodes = nodes, score = bestScore }
	end
	return { steps = steps }
end

return M
