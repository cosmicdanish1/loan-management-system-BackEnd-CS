import { IsString, IsNotEmpty, IsOptional, Matches } from 'class-validator';

export class ActivateLicenseDto {
  @IsString()
  @IsNotEmpty()
  // PWT0-XXXX-XXXX-XXXX-XXXX (old format), PWT1-... or FLM1-... (signed keys, about 120-140 characters, may contain spaces or line breaks)
  @Matches(/^\s*(PWT0-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}|(?:PWT1|FLM1)-[A-Z0-9\s-]{20,400})\s*$/i, {
    message: 'License key must look like FLM1-XXXX-XXXX-... (or the older PWT1-... / PWT0-XXXX-XXXX-XXXX-XXXX)',
  })
  key: string;

  // Kept so older frontends that still send it do not fail validation. It is ignored: licenses bind to the server (ES-1058).
  @IsOptional()
  @IsString()
  machine_id?: string;
}

export class LicenseStatusResponse {
  status: 'active' | 'grace' | 'expired' | 'not_activated';
  days_remaining: number;
  grace_days_remaining: number;
  activated_at: Date | null;
  expires_at: Date | null;
  grace_ends_at: Date | null;
  customer_name: string | null;
  /** Trial / Standard / Annual / Multi-year / Custom (null for older key formats) */
  license_type: string | null;
  /** Grace days of this license (30 for older key formats) */
  grace_days: number | null;
  /** This server's ID in XXXXX-XXXXX form, to send to the vendor when requesting a license */
  server_id: string;
  /** true when the active license is bound to a server */
  server_bound: boolean;
  message: string;
}
