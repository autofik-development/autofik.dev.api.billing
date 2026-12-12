import { TypeOrmModuleOptions } from '@nestjs/typeorm';

export const databaseConfig = (): TypeOrmModuleOptions => ({
  type: 'mongodb',
  url: process.env.DATABASE_URI,
  database: process.env.DATABASE_NAME,
  synchronize: true,
  autoLoadEntities: true,
  logging: process.env.NODE_ENV === 'development',
});
