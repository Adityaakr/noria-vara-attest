-- anchored_block held the program's recorded_at_block, which is Gear's own block counter
-- (pallet-gear BlockNumber), not the block number: on Vara mainnet the counter runs 700 lower.
-- Keep that value as gear_block_height and set anchored_block to the block the message went in,
-- where the program stores the record unless the message queue was full. /verify checks the pair.
ALTER TABLE events ADD COLUMN gear_block_height BIGINT;
UPDATE events SET gear_block_height = anchored_block, anchored_block = block_number WHERE anchored_block IS NOT NULL;
