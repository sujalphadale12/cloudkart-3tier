CREATE DATABASE IF NOT EXISTS cloudkartdb;
USE cloudkartdb;

CREATE TABLE IF NOT EXISTS products (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  price DECIMAL(10, 2) NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  image_key VARCHAR(512) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  product_id INT NOT NULL,
  customer_name VARCHAR(255) NOT NULL,
  quantity INT NOT NULL,
  total_price DECIMAL(10, 2) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_orders_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

INSERT INTO products (name, price, stock, image_key)
SELECT 'DevOps Mechanical Keyboard', 129.00, 15, NULL
WHERE NOT EXISTS (SELECT 1 FROM products WHERE name = 'DevOps Mechanical Keyboard');

INSERT INTO products (name, price, stock, image_key)
SELECT 'AWS Cloud Architecture Handbook', 49.99, 25, NULL
WHERE NOT EXISTS (SELECT 1 FROM products WHERE name = 'AWS Cloud Architecture Handbook');
