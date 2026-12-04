# Staff Guide: Create / Modify Users (adding staff logins)

## Who can do it

Create/Modify Users (Administration > Security > Create/Modify Users) is an Administrator screen. Other roles are refused (error 403). Only a SYSTEM user can create or give the SYSTEM level, and only an Administrator can create or give the ADMINISTRATOR level.

## Create a new user

1. Open Administration > Security > Create/Modify Users.
2. Enter the user name: at most 20 characters, only letters, digits, dot, underscore and hyphen, no spaces.
3. Enter the first and last name, a valid e-mail, and a password of at least 6 characters (type it twice).
4. Pick the User Level (role). The level decides the default window rights.
5. Use the Access Privilege Matrix to move windows between Available and Active. A user needs at least one window right. Administrators and SYSTEM users always have every right, so their window rights cannot be set.
6. Turn "Transaction Auth" on only for people who may pass vouchers in Pass Transactions.
7. Click Save.

## Change an existing user

1. Search the user by name (partial name works) or use the lookup list, so that the user's details load.
2. Change the level, the windows, Transaction Auth or the password, and click Save. An Administrator can set a new password directly; the old password is not asked for.
3. To stop someone logging in, disable the user instead of deleting.

## Rules to know

- The last enabled Administrator cannot be deleted, demoted or disabled. Make another Administrator first.
- You cannot delete your own account, and you cannot change your own password here: use Change Password for that.
- Revoking all rights really blocks the user's access.

## Common messages and what to do

- "Username already exists" or "Email already exists": another user has it. Choose a different one.
- "User name is required.", "User name can be at most 20 characters.", "User name can contain only letters, digits, dot, underscore and hyphen (no spaces).": fix the user name.
- Password under 6 characters, or an e-mail that is not valid: correct it and save again.
- "A user needs at least one window right.": move at least one window to Active.
- "Cannot demote or disable the last admin user" or "Cannot delete the last admin user": create another Administrator first.
- "You cannot delete your own account." or "Use Change Password to change your own password.": ask another Administrator, or use Change Password.
- "Only a SYSTEM user can create or assign the SYSTEM level." or "Only an administrator can create or assign the ADMINISTRATOR level.": you do not have a high enough role for that level.
