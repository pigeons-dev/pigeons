"""The official Python SDK as a caller: call.py <agent url> <key> <binding> <text> [answer]"""
import asyncio, sys
import httpx
from a2a.client.client import ClientConfig
from a2a.client.client_factory import create_client
from a2a.helpers.proto_helpers import get_text_parts, new_text_message
from a2a.types.a2a_pb2 import GetTaskRequest, Role, SendMessageConfiguration, SendMessageRequest, TaskState
url, key, binding, text = sys.argv[1:5]; answer = sys.argv[5] if len(sys.argv) > 5 else None
async def main():
    async with httpx.AsyncClient(headers={"Authorization": f"Bearer {key}"}, timeout=70) as http:
        client = await create_client(url, ClientConfig(streaming=False, httpx_client=http, supported_protocol_bindings=[binding], use_client_preference=True))
        async def send(message):
            task = None
            async for event in client.send_message(SendMessageRequest(message=message)):
                if event.HasField("task"): task = event.task
            while task.status.state in (TaskState.TASK_STATE_SUBMITTED, TaskState.TASK_STATE_WORKING):
                await asyncio.sleep(1.5); task = await client.get_task(GetTaskRequest(id=task.id))
            return task
        task = await send(new_text_message(text, role=Role.ROLE_USER))
        if task.status.state == TaskState.TASK_STATE_INPUT_REQUIRED:
            print("ASKED", " ".join(get_text_parts(task.status.message.parts)))
            task = await send(new_text_message(answer, role=Role.ROLE_USER, task_id=task.id, context_id=task.context_id))
        print(TaskState.Name(task.status.state), " ".join(t for a in task.artifacts for t in get_text_parts(a.parts)) or " ".join(get_text_parts(task.status.message.parts)))
asyncio.run(main())
