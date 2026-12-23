const authService = require('./auth.service');
const ApiResponse = require('../../core/utils/ApiResponse');
const asyncHandler = require('../../core/utils/asyncHandler');

const register = asyncHandler(async(req, res) => {
    const result = await authService.registerVerified(req.body);

    res.status(201).json(
        ApiResponse.created(result, 'Registration successful')
    );
});

const login = asyncHandler(async(req, res) => {
    const { email, password, portal } = req.body;

    /* `portal` names the sign-in screen: 'admin' for /admin/login, 'member'
       for /login. The service refuses the wrong one — see `assertPortal`. */
    const result = await authService.login(email, password, { portal });

    res.json(
        ApiResponse.success(result, 'Login successful')
    );
});

const refreshToken = asyncHandler(async(req, res) => {
    const { refreshToken } = req.body;

    const tokens = await authService.refreshToken(refreshToken);

    res.json(
        ApiResponse.success(tokens, 'Token refreshed')
    );
});

const logout = asyncHandler(async(req, res) => {
    await authService.logout(req.user.userId);

    res.json(
        ApiResponse.success(null, 'Logout successful')
    );
});

const getCurrentUser = asyncHandler(async(req, res) => {
    // The whole token is passed, not just the id: admins have no row in `users`
    // and are located by the email claim instead.
    const user = await authService.getCurrentUser(req.user.userId, req.user);

    res.json(
        ApiResponse.success(user, 'User fetched successfully')
    );
});

/**
 * Always answers the same way, whether or not the address is registered.
 * See the note in authService.requestPasswordReset.
 */
const forgotPassword = asyncHandler(async(req, res) => {
    const { email, portal } = req.body;

    const result = await authService.requestPasswordReset(email, { portal });

    res.json(ApiResponse.success(result, result.message));
});

const verifyResetToken = asyncHandler(async(req, res) => {
    const token = req.query.token || req.body.token;
    const portal = req.query.portal || req.body.portal;

    const result = await authService.verifyResetToken(token, { portal });

    res.json(ApiResponse.success(result));
});

const resetPassword = asyncHandler(async(req, res) => {
    const { token, newPassword, password, portal } = req.body;

    // `password` is accepted as an alias so a client that reuses its
    // change-password form field does not silently send nothing.
    await authService.resetPassword(token, newPassword || password, { portal });

    res.json(
        ApiResponse.success(null, 'Password reset successfully. You can now sign in.')
    );
});

const changePassword = asyncHandler(async(req, res) => {
    const { oldPassword, newPassword } = req.body;

    await authService.changePassword(req.user.userId, oldPassword, newPassword);

    res.json(
        ApiResponse.success(null, 'Password changed successfully')
    );
});

const setFirstPassword = asyncHandler(async(req, res) => {
    const capabilities = await authService.setFirstPassword(req.user, req.body.newPassword, req.body.confirmPassword);
    res.set('Cache-Control', 'no-store').json(ApiResponse.success(capabilities,
        'Password set. You can now use email and password or your linked social account to sign in.'));
});

const deleteOwnAccount = asyncHandler(async(req, res) => {
    const result = await require('../members/memberDeletion.service').removeOwn(req.user.userId, req.body || {});
    res.set('Cache-Control', 'no-store').json(ApiResponse.success(result, 'Your account has been deleted.'));
});

module.exports = {
    deleteOwnAccount,
    register,
    login,
    refreshToken,
    logout,
    getCurrentUser,
    changePassword,
    setFirstPassword,
    forgotPassword,
    verifyResetToken,
    resetPassword
};
