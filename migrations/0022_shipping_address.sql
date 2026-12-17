-- All Orders: the Shipping Address of the Amazon orders file (where Amazon delivers the item), as the last column. The Amazon import fills it.
ALTER TABLE orders
  ADD COLUMN `shipping_address` TEXT NULL;
-- (when an admin already added a column with this name, the import writes into that one)
INSERT INTO column_defs (`field`, `header`, `label`, `kind`, `position`, `custom`, `deleted`)
SELECT 'shipping_address', 'Shipping Address', 'Shipping Address', 'text', (SELECT IFNULL(MAX(position), 0) + 1 FROM column_defs), 0, 0
WHERE NOT EXISTS (SELECT 1 FROM column_defs WHERE `header` = 'Shipping Address' AND `deleted` = 0);
