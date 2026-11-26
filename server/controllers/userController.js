const pool = require('../config/db');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { forgetAccount } = require('../middleware/auth');

// Get all users
const getAllUsers = async (req, res) => {
  try {
    console.log('📋 Fetching all users...');
    const [rows] = await pool.query(`
      SELECT 
        id,
        name,
        phone,
        email,
        role,
        status,
        last_login as lastLogin,
        DATE_FORMAT(created_at, '%d %b %Y') as createdAt
      FROM users 
      WHERE role != 'superadmin'
      ORDER BY id DESC
    `);
    
    console.log(`✅ Found ${rows.length} users`);
    res.status(200).json({
      success: true,
      data: rows
    });
  } catch (error) {
    console.error('❌ Error fetching users:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching users',
      error: error.message
    });
  }
};

const PAID_THRESHOLD = 1;
const money = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;

// A retailer's outstanding is the opening balance still due plus the unpaid
// part of their bills -- the same sum the payment code keeps in
// retailers.outstanding.
const getRetailerBalance = async (db, userId) => {
  const [[retailer]] = await db.query('SELECT id FROM retailers WHERE user_id = ?', [userId]);
  if (!retailer) return null;
  const [[row]] = await db.query(
    `SELECT
       COALESCE((SELECT original_amount FROM retailer_opening_balances WHERE retailer_id = ?), 0) AS openingOriginal,
       COALESCE((SELECT remaining_amount FROM retailer_opening_balances WHERE retailer_id = ?), 0) AS openingRemaining,
       COALESCE((SELECT SUM(balance) FROM orders WHERE retailer_id = ? AND order_status != 'cancelled' AND balance >= ?), 0) AS billsDue`,
    [retailer.id, retailer.id, retailer.id, PAID_THRESHOLD]
  );
  const openingRemaining = money(row.openingRemaining);
  const billsDue = money(row.billsDue);
  return {
    retailerId: retailer.id,
    openingOriginal: money(row.openingOriginal),
    openingRemaining,
    billsDue,
    outstanding: money(openingRemaining + billsDue),
  };
};

// Get single user by ID
const getUserById = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query(`
      SELECT 
        id,
        name,
        phone,
        email,
        role,
        status,
        last_login as lastLogin,
        DATE_FORMAT(created_at, '%d %b %Y') as createdAt
      FROM users 
      WHERE id = ?
    `, [id]);
    
    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const user = rows[0];
    // Retailers: send the balance so the Edit dialog can show it and let an
    // admin correct the opening amount.
    if (user.role === 'retailer') {
      const balance = await getRetailerBalance(pool, user.id);
      if (balance) user.balance = balance;
    }

    res.status(200).json({
      success: true,
      data: user
    });
  } catch (error) {
    console.error('❌ Error fetching user:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching user',
      error: error.message
    });
  }
};

// Create new user with automatic profile creation
const createUser = async (req, res) => {
  const connection = await pool.getConnection();
  
  try {
    const { name, email, phone, role, password, openingOutstanding } = req.body;
    // The super admin account is managed only from Security → Accounts.
    if (role === 'superadmin') {
      return res.status(403).json({ success: false, message: 'That role cannot be created here' });
    }
    
    // Validate input
    if (!name || !phone || !role || !password) {
      return res.status(400).json({
        success: false,
        message: 'Name, phone, role, and password are required'
      });
    }

    // Opening outstanding is optional and only meaningful for retailers --
    // used to carry over a balance a shop already owed from before they
    // were entered into this system (from the old Excel records).
    let openingOutstandingAmount = 0;
    if (openingOutstanding !== undefined && openingOutstanding !== null && openingOutstanding !== '') {
      openingOutstandingAmount = parseFloat(openingOutstanding);
      if (Number.isNaN(openingOutstandingAmount) || openingOutstandingAmount < 0) {
        return res.status(400).json({
          success: false,
          message: 'Opening outstanding must be a number 0 or greater',
        });
      }
    }
    
    // Start transaction
    await connection.beginTransaction();
    
    // Check if phone already exists
    const [existingPhone] = await connection.query(
      'SELECT id FROM users WHERE phone = ?',
      [phone]
    );
    
    if (existingPhone.length > 0) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: 'User with this phone number already exists'
      });
    }
    
    // Check if email exists (if provided)
    if (email) {
      const [existingEmail] = await connection.query(
        'SELECT id FROM users WHERE email = ?',
        [email]
      );
      
      if (existingEmail.length > 0) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: 'User with this email already exists'
        });
      }
    }
    
    // Hash password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);
    
    // Insert user
    const [result] = await connection.query(`
      INSERT INTO users (name, email, phone, password, role, status)
      VALUES (?, ?, ?, ?, ?, 'active')
    `, [name, email, phone, hashedPassword, role]);
    
    const userId = result.insertId;
    console.log(`✅ User created with ID: ${userId}`);
    
    // ✅ AUTOMATICALLY CREATE PROFILE BASED ON ROLE
    if (role === 'retailer') {
      // Create retailer profile
      const [retailerResult] = await connection.query(`
        INSERT INTO retailers (
          user_id,
          owner_name,
          shop_name,
          phone,
          email,
          address,
          area,
          city,
          pincode,
          credit_limit,
          outstanding,
          status,
          joined_date
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURDATE())
      `, [
        userId,
        name,
        `${name}'s Shop`,
        phone,
        email || null,
        null,  // address
        null,  // area
        null,  // city
        null,  // pincode
        50000, // default credit limit
        0,     // outstanding balance -- set below if there's an opening amount
        'active'
      ]);
      const retailerId = retailerResult.insertId;
      console.log(`✅ Retailer profile created for ${name}`);

      // If an opening outstanding amount was entered, record it in its own
      // table rather than as a synthetic order -- this is the amount a
      // shop already owed before being entered into this system, and it
      // needs to behave as its own distinct, oldest debt: added to (never
      // lost when) later orders come in, and paid off before any regular
      // bill when a payment is recorded.
      if (openingOutstandingAmount > 0) {
        await connection.query(
          `INSERT INTO retailer_opening_balances (retailer_id, original_amount, remaining_amount, notes)
           VALUES (?, ?, ?, ?)`,
          [
            retailerId,
            openingOutstandingAmount,
            openingOutstandingAmount,
            'Opening balance carried over from previous records',
          ]
        );

        await connection.query(
          `UPDATE retailers SET outstanding = ? WHERE id = ?`,
          [openingOutstandingAmount, retailerId]
        );
        console.log(`💰 Opening outstanding of ₹${openingOutstandingAmount} recorded for ${name}`);
      }
      
    } else if (role === 'driver') {
      // Create driver profile
      await connection.query(`
        INSERT INTO drivers (
          user_id,
          name,
          phone,
          vehicle_number,
          vehicle_type,
          license_number,
          status,
          daily_salary,
          joined_date
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURDATE())
      `, [
        userId,
        name,
        phone,
        null,  // vehicle_number (to be added later)
        null,  // vehicle_type (to be added later)
        null,  // license_number (to be added later)
        'available',
        0      // daily_salary (to be set later)
      ]);
      console.log(`✅ Driver profile created for ${name}`);
    }
    
    // Commit transaction
    await connection.commit();
    
    // Get the newly created user
    const [newUser] = await connection.query(`
      SELECT 
        id,
        name,
        phone,
        email,
        role,
        status,
        DATE_FORMAT(created_at, '%d %b %Y') as createdAt
      FROM users 
      WHERE id = ?
    `, [userId]);
    
    res.status(201).json({
      success: true,
      message: `User created successfully with ${role} profile`,
      data: newUser[0]
    });
    
  } catch (error) {
    await connection.rollback();
    console.error('❌ Error creating user:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating user',
      error: error.message
    });
  } finally {
    connection.release();
  }
};

// Update user
const updateUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, role, status } = req.body;
    // Email is unique, so a blank one is stored as NULL rather than ''.
    const email = typeof req.body.email === 'string' && req.body.email.trim() && req.body.email.trim() !== 'N/A'
      ? req.body.email.trim()
      : null;
    if (role === 'superadmin') {
      return res.status(403).json({ success: false, message: 'That role cannot be given here' });
    }
    
    // Check if user exists
    const [existing] = await pool.query(
      'SELECT id FROM users WHERE id = ?',
      [id]
    );
    
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }
    
    // Check if phone exists for other users
    const [phoneCheck] = await pool.query(
      'SELECT id FROM users WHERE phone = ? AND id != ?',
      [phone, id]
    );
    
    if (phoneCheck.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Another user already has this phone number'
      });
    }
    
    // Check if email exists for other users
    if (email) {
      const [emailCheck] = await pool.query(
        'SELECT id FROM users WHERE email = ? AND id != ?',
        [email, id]
      );
      
      if (emailCheck.length > 0) {
        return res.status(400).json({
          success: false,
          message: 'Another user already has this email'
        });
      }
    }
    
    // Opening outstanding (retailers only; admin or super admin): the balance
    // entered when the shop was added. Sent only when it is being changed.
    const { openingOutstanding } = req.body;
    let newOpening = null;
    if (openingOutstanding !== undefined && openingOutstanding !== null && openingOutstanding !== '') {
      newOpening = money(openingOutstanding);
      if (!Number.isFinite(parseFloat(openingOutstanding)) || newOpening < 0) {
        return res.status(400).json({
          success: false,
          message: 'Opening outstanding must be a number 0 or greater',
        });
      }
    }

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      await connection.query(`
        UPDATE users
        SET name = ?, email = ?, phone = ?, role = ?, status = ?
        WHERE id = ?
      `, [name, email, phone, role, status, id]);

      if (newOpening !== null) {
        const [[retailer]] = await connection.query(
          'SELECT id FROM retailers WHERE user_id = ? FOR UPDATE',
          [id]
        );
        if (!retailer) {
          await connection.rollback();
          return res.status(400).json({ success: false, message: 'Opening outstanding is only for retailers' });
        }

        const [[opening]] = await connection.query(
          'SELECT id, original_amount, remaining_amount FROM retailer_opening_balances WHERE retailer_id = ? FOR UPDATE',
          [retailer.id]
        );
        const oldRemaining = money(opening?.remaining_amount);
        if (newOpening !== oldRemaining) {
          if (opening) {
            // Move the original by the same amount, so payments already made
            // against the opening balance still count.
            const newOriginal = Math.max(money(opening.original_amount) + (newOpening - oldRemaining), newOpening);
            await connection.query(
              'UPDATE retailer_opening_balances SET original_amount = ?, remaining_amount = ? WHERE id = ?',
              [money(newOriginal), newOpening, opening.id]
            );
          } else {
            await connection.query(
              `INSERT INTO retailer_opening_balances (retailer_id, original_amount, remaining_amount, notes)
               VALUES (?, ?, ?, ?)`,
              [retailer.id, newOpening, newOpening, `Opening balance set by ${req.user?.name || 'admin'}`]
            );
          }

          await connection.query(
            `UPDATE retailers SET outstanding = (
               COALESCE((SELECT remaining_amount FROM retailer_opening_balances WHERE retailer_id = ?), 0) +
               COALESCE((SELECT SUM(balance) FROM orders WHERE retailer_id = ? AND order_status != 'cancelled' AND balance >= ?), 0)
             ) WHERE id = ?`,
            [retailer.id, retailer.id, PAID_THRESHOLD, retailer.id]
          );
          req.auditSummary = `Opening outstanding for ${name} changed from ₹${oldRemaining} to ₹${newOpening}`;
        }
      }

      await connection.commit();
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }

    // Get updated user
    const [updated] = await pool.query(`
      SELECT 
        id,
        name,
        phone,
        email,
        role,
        status,
        DATE_FORMAT(created_at, '%d %b %Y') as createdAt
      FROM users 
      WHERE id = ?
    `, [id]);
    
    console.log(`✅ User ${id} updated successfully`);
    
    res.status(200).json({
      success: true,
      message: 'User updated successfully',
      data: updated[0]
    });
  } catch (error) {
    console.error('❌ Error updating user:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating user',
      error: error.message
    });
  }
};

// Delete user
const deleteUser = async (req, res) => {
  try {
    const { id } = req.params;
    console.log(`🗑️ Deleting user ${id}`);
    
    // Check if user exists
    const [existing] = await pool.query(
      'SELECT id, role FROM users WHERE id = ?',
      [id]
    );
    
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }
    
    // Prevent deleting the last admin
    if (existing[0].role === 'admin') {
      const [adminCount] = await pool.query(
        'SELECT COUNT(*) as count FROM users WHERE role = "admin"'
      );
      if (adminCount[0].count <= 1) {
        return res.status(400).json({
          success: false,
          message: 'Cannot delete the last admin user'
        });
      }
    }
    
    // Delete user (cascading delete will remove profile)
    await pool.query('DELETE FROM users WHERE id = ?', [id]);
    
    console.log(`✅ User ${id} deleted successfully`);
    
    res.status(200).json({
      success: true,
      message: 'User deleted successfully'
    });
  } catch (error) {
    console.error('❌ Error deleting user:', error);
    res.status(500).json({
      success: false,
      message: 'Error deleting user',
      error: error.message
    });
  }
};

// Toggle user status
const toggleUserStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    
    console.log(`🔄 Toggling user ${id} to ${status}`);
    
    // Check if user exists
    const [existing] = await pool.query(
      'SELECT id, role FROM users WHERE id = ?',
      [id]
    );
    
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }
    
    // Prevent deactivating the last admin
    if (existing[0].role === 'admin' && status === 'inactive') {
      const [adminCount] = await pool.query(
        'SELECT COUNT(*) as count FROM users WHERE role = "admin" AND status = "active"'
      );
      if (adminCount[0].count <= 1) {
        return res.status(400).json({
          success: false,
          message: 'Cannot deactivate the last active admin'
        });
      }
    }
    
    await pool.query(
      'UPDATE users SET status = ? WHERE id = ?',
      [status, id]
    );
    forgetAccount(id);
    
    console.log(`✅ User ${id} status updated to ${status}`);
    
    res.status(200).json({
      success: true,
      message: `User status updated to ${status}`,
      data: { id, status }
    });
  } catch (error) {
    console.error('❌ Error toggling user status:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating user status',
      error: error.message
    });
  }
};

// Save a new password hash and sign that account out of every device.
const setPassword = async (id, hashedPassword) => {
  try {
    await pool.query('UPDATE users SET password = ?, password_changed_ms = ? WHERE id = ?', [hashedPassword, Date.now(), id]);
  } catch {
    await pool.query('UPDATE users SET password = ? WHERE id = ?', [hashedPassword, id]);
  }
  forgetAccount(id);
};

// /api/users/:id routes: the super admin account is invisible here (it is
// managed from Security → Accounts), and the target user is noted for the
// activity log.
const loadTargetUser = async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT id, name, role FROM users WHERE id = ?', [req.params.id]);
    if (rows.length && rows[0].role === 'superadmin') {
      req.auditTarget = { type: 'user', id: rows[0].id, name: `${rows[0].name} (super admin)` };
      req.auditSummary = 'Blocked: tried to change the super admin account';
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    if (rows.length) req.auditTarget = { type: 'user', id: rows[0].id, name: `${rows[0].name} (${rows[0].role})` };
    next();
  } catch (error) {
    next(error);
  }
};

// Update user password
const updatePassword = async (req, res) => {
  try {
    const { id } = req.params;
    const { password } = req.body;
    
    if (!password || password.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 6 characters'
      });
    }
    
    // Check if user exists
    const [existing] = await pool.query(
      'SELECT id FROM users WHERE id = ?',
      [id]
    );
    
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }
    
    // Hash new password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);
    
    await setPassword(id, hashedPassword);
    
    res.status(200).json({
      success: true,
      message: 'Password updated successfully'
    });
  } catch (error) {
    console.error('❌ Error updating password:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating password',
      error: error.message
    });
  }
};

// Update last login timestamp
const updateLastLogin = async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query(
      'UPDATE users SET last_login = NOW() WHERE id = ?',
      [id]
    );
    res.status(200).json({
      success: true,
      message: 'Last login updated successfully'
    });
  } catch (error) {
    console.error('❌ Error updating last login:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating last login',
      error: error.message
    });
  }
};

module.exports = {
  getAllUsers,
  getUserById,
  createUser,
  updateUser,
  deleteUser,
  toggleUserStatus,
  updatePassword,
  updateLastLogin,
  loadTargetUser,
  setPassword,
};