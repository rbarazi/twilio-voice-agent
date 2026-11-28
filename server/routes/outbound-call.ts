import { FastifyInstance } from 'fastify';
import { OutboundCallRequest, OutboundCallResponse } from '../types/index.js';
import { CallRequestError, startOutboundCall } from '../services/call-control.js';
import { logger } from '../utils/logger.js';

export async function outboundCallRoutes(fastify: FastifyInstance) {
  fastify.post<{ Body: OutboundCallRequest }>(
    '/twilio/outbound-call',
    async (request, reply) => {
      try {
        const { to, task, agentConfig } = request.body ?? ({} as OutboundCallRequest);
        const call = await startOutboundCall({ to, task, agentConfig });

        return reply.send({
          success: true,
          callSid: call.callSid,
          status: 'initiated',
          estimatedDuration: '60-120 seconds',
        } as OutboundCallResponse);
      } catch (error) {
        if (error instanceof CallRequestError) {
          return reply.code(400).send({
            success: false,
            error: error.message,
            code: error.code,
          } as OutboundCallResponse);
        }

        logger.error('Failed to initiate outbound call', error);

        return reply.code(500).send({
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
          code: 'CALL_FAILED',
        } as OutboundCallResponse);
      }
    }
  );
}
