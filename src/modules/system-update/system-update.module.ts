import { Module } from '@nestjs/common';
import { SystemUpdateController } from './system-update.controller';
import { SystemUpdateService } from './system-update.service';

@Module({
  controllers: [SystemUpdateController],
  providers: [SystemUpdateService],
  exports: [SystemUpdateService], // read by the Kova AI system_status tool
})
export class SystemUpdateModule {}
