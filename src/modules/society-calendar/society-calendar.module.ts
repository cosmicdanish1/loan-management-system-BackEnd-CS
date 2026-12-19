import { Module } from '@nestjs/common';
import { SocietyCalendarController } from './society-calendar.controller';
import { SocietyCalendarService } from './society-calendar.service';

@Module({
  controllers: [SocietyCalendarController],
  providers: [SocietyCalendarService],
  exports: [SocietyCalendarService], // Kova AI calendar tool
})
export class SocietyCalendarModule {}
