-- Audit: what Amazon says each order number is (from the orders file), to find rows whose Source Order Number belongs to another product.
CREATE TABLE amazon_items (
  `order_no` VARCHAR(40) NOT NULL,
  `title_key` CHAR(32) NOT NULL COMMENT 'MD5 of the title: an order can hold several products',
  `title` TEXT NOT NULL,
  `last_seen` DATETIME NOT NULL,
  PRIMARY KEY (`order_no`, `title_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- A flagged row a person checked and found correct. It counts only while the row keeps this order number and product name.
CREATE TABLE audit_ok (
  `rn` BIGINT UNSIGNED NOT NULL,
  `order_no` TEXT NOT NULL,
  `product` TEXT NOT NULL,
  `by_name` VARCHAR(100) NOT NULL DEFAULT '',
  `at` DATETIME NOT NULL,
  PRIMARY KEY (`rn`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
