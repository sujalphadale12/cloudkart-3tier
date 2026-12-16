require('dotenv').config();

const express = require('express');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const multer = require('multer');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const AWS_REGION = process.env.AWS_REGION || 'ap-south-1';
const S3_BUCKET = (process.env.S3_BUCKET || '').trim();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Disable response caching on API routes so ALB load balancing & DB updates reflect immediately
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

// AWS S3 Client — automatically uses EC2 IAM Instance Profile credentials (no hardcoded keys)
const s3Client = new S3Client({ region: AWS_REGION });

// Multer in-memory upload (10 MB limit) — avoids local disk permission or missing uploads/ directory issues
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype || !file.mimetype.startsWith('image/')) {
      return cb(new Error('Only image files (PNG, JPG, WEBP, GIF) are allowed.'));
    }
    cb(null, true);
  }
});

// Amazon RDS MySQL 8.0 Connection Pool with TLS enabled (fixes caching_sha2_password errors)
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  database: process.env.DB_NAME || 'cloudkartdb',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  ssl: { rejectUnauthorized: false }
});

// Safe, cluster-aware DB initialization using MySQL advisory lock (safe under PM2 -i max)
async function initDatabase() {
  const conn = await pool.getConnection();
  try {
    await conn.query("SELECT GET_LOCK('cloudkart_schema_init', 10)");

    await conn.query(`
      CREATE TABLE IF NOT EXISTS products (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        price DECIMAL(10, 2) NOT NULL,
        stock INT NOT NULL DEFAULT 0,
        image_key VARCHAR(512) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id INT AUTO_INCREMENT PRIMARY KEY,
        product_id INT NOT NULL,
        customer_name VARCHAR(255) NOT NULL,
        quantity INT NOT NULL,
        total_price DECIMAL(10, 2) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT fk_orders_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
      )
    `);

    const [rows] = await conn.query('SELECT COUNT(*) AS count FROM products');
    if (rows[0].count === 0) {
      await conn.query(
        'INSERT INTO products (name, price, stock, image_key) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
        [
          'DevOps Mechanical Keyboard', 129.00, 15, null,
          'AWS Cloud Architecture Handbook', 49.99, 25, null
        ]
      );
      console.log('[DB] Seeded initial CloudKart catalog items.');
    }
  } finally {
    try {
      await conn.query("SELECT RELEASE_LOCK('cloudkart_schema_init')");
    } catch (_) {
      // Ignore lock release errors
    }
    conn.release();
  }
}

async function generatePresignedUrl(imageKey) {
  if (!imageKey || !S3_BUCKET) return null;
  try {
    const command = new GetObjectCommand({
      Bucket: S3_BUCKET,
      Key: imageKey
    });
    return await getSignedUrl(s3Client, command, { expiresIn: 3600 });
  } catch (err) {
    console.error('[S3] Failed to generate presigned URL for key:', imageKey, err.message);
    return null;
  }
}

// 1. ALB Target Group Health Check Endpoint
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.status(200).json({
      status: 'healthy',
      app_server: os.hostname(),
      database: 'connected',
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error('[HEALTH] Database check failed:', err.message);
    res.status(503).json({
      status: 'unhealthy',
      app_server: os.hostname(),
      error: err.message
    });
  }
});

// 2. App Tier Metadata Endpoint (used by frontend banner to prove Internal ALB load balancing)
app.get('/api/info', (req, res) => {
  res.json({
    app_server: os.hostname(),
    hostname: os.hostname(),
    region: AWS_REGION,
    s3_configured: Boolean(S3_BUCKET)
  });
});

// 3. List All Products (with S3 Presigned Image URLs)
app.get('/api/products', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, name, price, stock, image_key, created_at FROM products ORDER BY id DESC'
    );

    const products = await Promise.all(
      rows.map(async (item) => ({
        ...item,
        price: Number(item.price),
        stock: Number(item.stock),
        image_url: await generatePresignedUrl(item.image_key)
      }))
    );

    res.json(products);
  } catch (err) {
    console.error('[GET /api/products] Error:', err);
    res.status(500).json({ error: 'Failed to load products from RDS MySQL.', details: err.message });
  }
});

// 4. Add New Product (Uploads Optional Image to Private S3 + Saves Metadata to RDS)
app.post('/api/products', upload.single('image'), async (req, res) => {
  try {
    const name = (req.body.name || '').trim();
    const price = Number(req.body.price);
    const stock = Number(req.body.stock);

    if (!name) {
      return res.status(400).json({ error: 'Product name is required.' });
    }
    if (!Number.isFinite(price) || price < 0) {
      return res.status(400).json({ error: 'Price must be a valid non-negative number.' });
    }
    if (!Number.isInteger(stock) || stock < 0) {
      return res.status(400).json({ error: 'Initial stock must be a valid non-negative whole number.' });
    }

    let imageKey = null;

    if (req.file) {
      if (!S3_BUCKET) {
        return res.status(500).json({ error: 'S3_BUCKET is not configured in /opt/cloudkart-3tier/.env.' });
      }

      const ext = path.extname(req.file.originalname || '').toLowerCase() || '.png';
      const baseName = path
        .basename(req.file.originalname || 'product', ext)
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 60);

      imageKey = `products/${Date.now()}-${baseName}${ext}`;

      // No ACL field — fully compatible with private S3 buckets (Bucket Owner Enforced)
      await s3Client.send(
        new PutObjectCommand({
          Bucket: S3_BUCKET,
          Key: imageKey,
          Body: req.file.buffer,
          ContentType: req.file.mimetype
        })
      );
    }

    const [result] = await pool.query(
      'INSERT INTO products (name, price, stock, image_key) VALUES (?, ?, ?, ?)',
      [name, price.toFixed(2), stock, imageKey]
    );

    const imageUrl = await generatePresignedUrl(imageKey);

    res.status(201).json({
      id: result.insertId,
      name,
      price: Number(price.toFixed(2)),
      stock,
      image_key: imageKey,
      image_url: imageUrl,
      handled_by: os.hostname()
    });
  } catch (err) {
    console.error('[POST /api/products] Error:', err);
    res.status(500).json({
      error: 'Failed to save product to RDS & S3.',
      details: err.message
    });
  }
});

// 5. List Recent Customer Orders
app.get('/api/orders', async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT
        o.id,
        o.product_id,
        p.name AS product_name,
        o.customer_name,
        o.quantity,
        o.total_price,
        o.created_at
      FROM orders o
      JOIN products p ON o.product_id = p.id
      ORDER BY o.id DESC
      LIMIT 50
    `);

    const orders = rows.map((row) => ({
      ...row,
      quantity: Number(row.quantity),
      total_price: Number(row.total_price)
    }));

    res.json(orders);
  } catch (err) {
    console.error('[GET /api/orders] Error:', err);
    res.status(500).json({ error: 'Failed to load orders from RDS MySQL.', details: err.message });
  }
});

// 6. Place Customer Order (Transactional Stock Decrement in RDS)
app.post('/api/orders', async (req, res) => {
  const productId = Number(req.body.product_id);
  const customerName = (req.body.customer_name || '').trim();
  const quantity = Number(req.body.quantity);

  if (!Number.isInteger(productId) || productId <= 0) {
    return res.status(400).json({ error: 'Please select a valid product.' });
  }
  if (!customerName) {
    return res.status(400).json({ error: 'Customer name is required.' });
  }
  if (!Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ error: 'Order quantity must be at least 1.' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [products] = await conn.query(
      'SELECT id, name, price, stock FROM products WHERE id = ? FOR UPDATE',
      [productId]
    );

    if (products.length === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'Selected product was not found.' });
    }

    const product = products[0];
    if (product.stock < quantity) {
      await conn.rollback();
      return res.status(400).json({
        error: `Insufficient stock for "${product.name}". Only ${product.stock} left.`
      });
    }

    const totalPrice = Number((Number(product.price) * quantity).toFixed(2));

    await conn.query('UPDATE products SET stock = stock - ? WHERE id = ?', [quantity, productId]);

    const [orderResult] = await conn.query(
      'INSERT INTO orders (product_id, customer_name, quantity, total_price) VALUES (?, ?, ?, ?)',
      [productId, customerName, quantity, totalPrice]
    );

    await conn.commit();

    res.status(201).json({
      id: orderResult.insertId,
      product_id: productId,
      product_name: product.name,
      customer_name: customerName,
      quantity,
      total_price: totalPrice,
      handled_by: os.hostname()
    });
  } catch (err) {
    await conn.rollback();
    console.error('[POST /api/orders] Error:', err);
    res.status(500).json({ error: 'Failed to place order in RDS MySQL.', details: err.message });
  } finally {
    conn.release();
  }
});

// Express Error Handler (Multer file-size & file-type errors)
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Image file exceeds the 10 MB upload limit.' });
    }
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }
  if (err) {
    return res.status(400).json({ error: err.message || 'Invalid request.' });
  }
  next();
});

// Start Server after verifying DB schema
initDatabase()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`[CloudKart API] Running on port ${PORT} | Host: ${os.hostname()} | S3 Bucket: ${S3_BUCKET || 'NOT SET'}`);
    });
  })
  .catch((err) => {
    console.error('[FATAL] Failed to initialize RDS MySQL database:', err);
    process.exit(1);
  });
