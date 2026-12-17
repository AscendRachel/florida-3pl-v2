-- Audit > Michael's: the orders of the Michael's file (one line is one item), to compare customer name, address and QTY with All Orders.
CREATE TABLE michaels_items (
  `order_no` VARCHAR(40) NOT NULL,
  `line` INT UNSIGNED NOT NULL,
  `product` TEXT NOT NULL,
  `customer` TEXT NOT NULL,
  `address` TEXT NOT NULL,
  `qty` INT NULL,
  `last_seen` DATETIME NOT NULL,
  PRIMARY KEY (`order_no`, `line`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- An order with a difference that a person checked and found correct. It counts only while the differences stay the same.
CREATE TABLE michaels_ok (
  `order_no` VARCHAR(40) NOT NULL PRIMARY KEY,
  `seen` TEXT NOT NULL COMMENT 'the differences at that moment',
  `by_name` VARCHAR(100) NOT NULL DEFAULT '',
  `at` DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
