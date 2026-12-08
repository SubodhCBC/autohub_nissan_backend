import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'auth:is-public';

/**
 * Opts a route out of authentication (sign-in, password reset, health).
 * Every other route requires a valid access token.
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
