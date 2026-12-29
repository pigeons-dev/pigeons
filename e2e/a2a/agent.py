"""An agent that has nothing to do with Pigeons: the official Python SDK, over both bindings.

What it does depends on the first word it is told:
  echo ...   answers at once
  ask ...    asks a question, and finishes with the answer
  slow N     works for N seconds and says so while it does
  block N    does not even answer the call for N seconds
  data       returns structured data
  fail       fails
"""

import asyncio
import json
import os
import sys

import uvicorn
from starlette.applications import Starlette
from starlette.responses import JSONResponse

from a2a.helpers.proto_helpers import new_data_part, new_task_from_user_message, new_text_part
from a2a.server.agent_execution import AgentExecutor
from a2a.server.request_handlers import DefaultRequestHandler
from a2a.server.routes import create_agent_card_routes, create_jsonrpc_routes, create_rest_routes
from a2a.server.tasks import InMemoryTaskStore, TaskUpdater
from a2a.types.a2a_pb2 import AgentCapabilities, AgentCard, AgentInterface, AgentSkill, HTTPAuthSecurityScheme, SecurityScheme

base, port, key, binding = sys.argv[1], int(sys.argv[2]), os.environ["AGENT_KEY"], sys.argv[3]


class Agent(AgentExecutor):
    async def execute(self, context, event_queue):
        said = context.get_user_input()
        task = context.current_task
        first = task is None
        if first:
            task = new_task_from_user_message(context.message)
            await event_queue.enqueue_event(task)
        updater = TaskUpdater(event_queue, task.id, task.context_id)
        text = lambda words: updater.new_agent_message([new_text_part(words)])
        word, _, rest = said.partition(" ")
        if not first:
            await updater.add_artifact([new_text_part(f"You answered: {said}")])
            return await updater.complete()
        if word == "ask":
            return await updater.requires_input(text(f"Which {rest}?"))
        if word == "fail":
            return await updater.failed(text("It broke"))
        if word == "slow":
            await updater.start_work(text("Working on it"))
            await asyncio.sleep(float(rest))
        if word == "data":
            await updater.add_artifact([new_data_part({"total": 42, "items": ["a", "b"]})])
            return await updater.complete()
        await updater.add_artifact([new_text_part(f"Echo: {said}")])
        await updater.complete()

    async def cancel(self, context, event_queue):
        await TaskUpdater(event_queue, context.task_id, context.context_id).cancel()


card = AgentCard(
    name="Python agent", description="Runs on the official Python SDK", version="1.0.0",
    supported_interfaces=[AgentInterface(url=f"{base}/{'rpc' if binding == 'JSONRPC' else 'rest'}", protocol_binding=binding, protocol_version="1.0")],
    capabilities=AgentCapabilities(streaming=True), default_input_modes=["text/plain"], default_output_modes=["text/plain"],
    security_schemes={"bearer": SecurityScheme(http_auth_security_scheme=HTTPAuthSecurityScheme(scheme="Bearer"))},
    skills=[AgentSkill(id="echo", name="Echo", description="Echoes", tags=["test"])],
)
handler = DefaultRequestHandler(agent_executor=Agent(), task_store=InMemoryTaskStore(), agent_card=card)
from starlette.middleware import Middleware
from starlette.middleware.base import BaseHTTPMiddleware

ROUTES = [*create_agent_card_routes(card), *create_jsonrpc_routes(handler, "/rpc"), *create_rest_routes(handler, path_prefix="/rest")]


async def guard(request, call_next):
    if not request.url.path.startswith("/.well-known"):
        if request.headers.get("authorization") != f"Bearer {key}":
            return JSONResponse({"error": {"message": "No"}}, status_code=401)
        body = (await request.body()).decode(errors="replace")
        if '"block ' in body:
            await asyncio.sleep(float(body.split('"block ')[1].split('"')[0]))
        print(json.dumps({"method": request.method, "path": request.url.path, "version": request.headers.get("a2a-version"), "body": body[:200]}), flush=True)
    return await call_next(request)


app = Starlette(routes=ROUTES, middleware=[Middleware(BaseHTTPMiddleware, dispatch=guard)])
uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
