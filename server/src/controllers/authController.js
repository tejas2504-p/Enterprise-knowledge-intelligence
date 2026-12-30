import User from '../models/User.js';
import generateToken from '../utils/generateToken.js';
import { getUserOrganizationWorkspaces } from '../utils/organizationContext.js';

// @desc    Register a new user
// @route   POST /api/auth/register
// @access  Public
export const register = async (req, res, next) => {
  try {
    const { name, email, password, department } = req.body;

    const userExists = await User.findOne({ email: email?.toLowerCase() });

    if (userExists) {
      res.status(400);
      throw new Error('User with this email already exists');
    }

    // Security: public registration always assigns standard 'user' role and ignores client-supplied role/org/ACL overrides
    const user = await User.create({
      name,
      email,
      password,
      role: 'user',
      organization: null,
      department: department || null,
      extraPermissions: [],
    });

    if (user) {
      generateToken(res, user._id);

      res.status(201).json({
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        organization: user.organization || null,
        organizationRef: user.organizationRef || null,
        organizations: [],
        department: user.department,
        avatar: user.avatar,
      });
    } else {
      res.status(400);
      throw new Error('Invalid user data');
    }
  } catch (error) {
    next(error);
  }
};

// @desc    Auth user & get token
// @route   POST /api/auth/login
// @access  Public
export const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    const user = await User.findOne({ email: email?.toLowerCase() }).select('+password');

    if (user && (await user.matchPassword(password))) {
      // Update last login
      user.lastLogin = new Date();
      await user.save();

      generateToken(res, user._id);
      const organizations = await getUserOrganizationWorkspaces(user);

      res.json({
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        organization: user.organization || null,
        organizationRef: user.organizationRef || null,
        organizations,
        department: user.department,
        avatar: user.avatar,
      });
    } else {
      res.status(401);
      throw new Error('Invalid email or password');
    }
  } catch (error) {
    next(error);
  }
};

// @desc    Get user profile
// @route   GET /api/auth/me
// @access  Private
export const getMe = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id);

    if (user) {
      const organizations = await getUserOrganizationWorkspaces(user);

      res.json({
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        organization: user.organization || null,
        organizationRef: user.organizationRef || null,
        organizations,
        department: user.department,
        avatar: user.avatar,
      });
    } else {
      res.status(404);
      throw new Error('User not found');
    }
  } catch (error) {
    next(error);
  }
};

// @desc    Logout user / clear cookie
// @route   POST /api/auth/logout
// @access  Public
export const logout = async (req, res, next) => {
  try {
    res.cookie('jwt', '', {
      httpOnly: true,
      expires: new Date(0),
    });
    res.status(200).json({ message: 'Logged out successfully' });
  } catch (error) {
    next(error);
  }
};
