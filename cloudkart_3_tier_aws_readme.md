# CloudKart — 3-Tier AWS E-Commerce Web Application

**CloudKart** is a highly available, scalable 3-tier web application deployed on **Amazon Web Services (AWS)** in the `ap-south-1` (Mumbai) region. It demonstrates production-style cloud architecture by separating the **Presentation (Web)**, **Application (API)**, and **Data (Database & Storage)** tiers across two Availability Zones.

---

## Project Overview

CloudKart allows users to:
- View a live product catalog stored in **Amazon RDS (MySQL 8.0)**.
- Add new products with image uploads stored securely in a **private Amazon S3 bucket** (delivered via temporary presigned URLs).
- Place customer orders with real-time transactional stock updates in RDS.
- Observe **live load balancing** as the UI displays the exact **Web EC2** and **App EC2** hostnames serving each request.

---

## System Architecture

```
                         [ Users / Browser ]
                                  |
                             HTTP (Port 80)
                                  v
                     [ Internet Gateway (IGW) ]
                                  |
                                  v
          +-----------------------------------------------+
          |     External ALB (external-web-alb :80)       |  <-- Public Subnets
          +-----------------------------------------------+
                       /                     \
                      v                       v
          [ Nginx Web EC2 (1a) ]   [ Nginx Web EC2 (1b) ]   <-- Web ASG (web-asg)
                      \                       /
                       \  HTTP :80 (/api/*)  /
                        v                   v
          +-----------------------------------------------+
          |         Internal ALB (app-alb :80)            |  <-- Private App Subnets
          +-----------------------------------------------+
                       /                     \
                      v                       v
          [ Node.js + PM2 (:3000) ] [ Node.js + PM2 (:3000) ] <-- App ASG (APP-ASG)
               |              \           /              |
               |               v         v               |
               |         [ Amazon RDS MySQL 8.0 ]        |  <-- Private DB Subnets
               |                (Port 3306, TLS)         |
               |                                         |
               +-------------> [ Amazon S3 ] <-----------+  <-- Private Bucket (IAM Role)
                           (PutObject / Presigned URL)
```

> **Tip:** You can also save your architecture diagram image as `docs/architecture.png` in your repo and embed it here with `![CloudKart Architecture](docs/architecture.png)`.

---

## How the 3 Tiers Work (Easy Explanation)

### 1. Presentation Tier (Web Tier)
- **Where it lives:** Public Subnets (`10.10.1.0/24` and `10.10.2.0/24`) across 2 Availability Zones.
- **What runs here:** **Nginx** on Ubuntu EC2 instances managed by `web-asg` behind an Internet-facing Load Balancer (`external-web-alb`).
- **Role:** Serves the static frontend (`index.html`), responds to `/web-info` with the Web server's hostname, and reverse-proxies all `/api/*` requests to the private Internal ALB.

### 2. Application Tier (App Tier)
- **Where it lives:** Private App Subnets (`10.10.3.0/24` and `10.10.4.0/24`) — **no public IP addresses**.
- **What runs here:** **Node.js + Express** managed by **PM2** (auto-started via `systemd` on boot) inside `APP-ASG` behind an Internal Load Balancer (`app-alb`).
- **Role:** Handles all business logic (`/api/products`, `/api/orders`, `/api/info`, `/health`), uploads images to S3 using an **IAM Instance Profile** (no hardcoded AWS keys), and queries RDS MySQL over TLS.

### 3. Data Tier (Database & Storage)
- **Where it lives:** Private DB Subnets (`10.10.5.0/24` and `10.10.6.0/24`) + Private Amazon S3 Bucket.
- **What runs here:** **Amazon RDS MySQL 8.0** and **Amazon S3** (with *Block All Public Access* enabled).
- **Role:** Persists product inventory and customer orders in MySQL, while S3 stores product images securely and serves them via short-lived presigned URLs.

---

## End-to-End Request Flow

1. A user opens `http://<external-web-alb-dns>` in their browser.
2. **External ALB** routes the request to a healthy **Nginx Web EC2** instance.
3. Nginx serves `index.html` directly from `/var/www/html/`.
4. When the page fetches `/api/products` or submits a new product, Nginx proxies the request to the **Internal ALB** (`app-alb`).
5. **Internal ALB** forwards the request to a healthy **Node.js App EC2** instance on Port `3000`.
6. Node.js reads/writes data in **RDS MySQL** (Port `3306`) and uploads/signs images in **S3** using its attached IAM Role (`cloudkart-ec2-role1`).

---

## Security & High Availability Highlights

- **Strict Security Group Chaining:** Each tier only accepts traffic from the Security Group immediately in front of it:
  - `external-alb-sg` (80 from `0.0.0.0/0`) → `web-sg` (80 from `external-alb-sg`) → `internal-alb-sg` (80 from `web-sg`) → `app-sg` (3000 from `internal-alb-sg`) → `db-sg` (3306 from `app-sg`).
- **Keyless Administration:** No SSH port (`22`) is exposed. All EC2 access uses **AWS Systems Manager (Session Manager)**.
- **Zero Hardcoded Credentials:** App EC2 instances authenticate to S3 using an **IAM Instance Profile** (`cloudkart-ec2-role1`).
- **Self-Healing & High Availability:** Both Web and App tiers run across 2 Availability Zones with Auto Scaling Groups (`Min: 2`) and ELB health checks. If an instance is terminated, AWS automatically launches a replacement from the Golden AMI.

---

## Project Repository Structure

```text
cloudkart-3tier/
├── server.js            # Node.js Express API (RDS TLS, S3 uploads, presigned URLs)
├── package.json         # Node.js dependencies
├── public/
│   └── index.html       # Frontend UI (product catalog, S3 upload form, order form)
├── nginx/
│   └── default          # Nginx reverse proxy configuration
├── sql/
│   └── schema.sql       # MySQL database schema & seed data
├── .env.example         # Environment variable template
├── .gitignore           # Excludes node_modules and .env
└── README.md            # Project documentation
```

---

## Quick Verification Checklist

- **Dual-Tier Load Balancing:** Refresh the browser 5 times and confirm both the **Web EC2** and **App EC2** hostnames change independently.
- **RDS Persistence & Private S3:** Add a product with an image (< 10 MB), refresh the page, and confirm the product and image load cleanly while S3 public access remains blocked.
- **Self-Healing:** Terminate one EC2 instance in `web-asg` or `APP-ASG` and confirm the site stays online while Auto Scaling launches a replacement.