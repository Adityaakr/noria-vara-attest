-- anchored_block held the program's recorded_at_block, which is Gear's own block counter
-- (pallet-gear BlockNumber), not the block number: on Vara mainnet the counter runs 700 lower.
-- Keep that value as gear_block_height and set anchored_block to the block the message went in,
-- where the program stores the record unless the message queue was full. /verify checks the pair.
-- anchored_block := block_number is exact for rows whose message ran in the block it was included
-- in on the first attempt (all rows of the only existing deployment, the 21-row mainnet test).
-- Legacy rows confirmed via a retry that got an already_recorded reply, or whose message ran in a
-- later block because the queue was full, may get the wrong block; /verify then reports
-- anchored_block_matches_gear_height: false (valid: false) for them. No chain backfill is done.
ALTER TABLE events ADD COLUMN gear_block_height BIGINT;
UPDATE events SET gear_block_height = anchored_block, anchored_block = block_number WHERE anchored_block IS NOT NULL;
